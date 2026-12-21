package com.citypharmacy.customer.model

/**
 * Strict, fail-safe parser for the published catalogue snapshot.
 *
 * Publisher compatibility (server customerAppPublisher.js, checked
 * 2026-12-21): every row always carries availability exactly
 * "available"|"not_available", requires_prescription as a Boolean,
 * sell_options with positive prices only (empty when no price is
 * set), mrp_* positive-or-null; the profile always carries
 * ordering/pickup/delivery_enabled as Booleans; the manifest always
 * carries chunk_count + product_count and chunks are chunk-000…
 * with a products list. Anything outside that shape is therefore
 * corruption, a partial publish, or a stale/mixed snapshot — never
 * a reason to guess in the customer's favour:
 *
 *  - availability unknown/missing/garbage -> NOT available (only
 *    the exact published "available" sells);
 *  - requires_prescription clears ONLY on an explicit Boolean
 *    false — missing/null/garbage keeps the prescription gate ON;
 *  - zero/negative/non-finite prices are dropped, and a product
 *    left with no valid sell option is not available;
 *  - ordering/pickup/delivery booleans default FALSE — only an
 *    explicit Boolean true opens ordering;
 *  - chunk completeness is verified against the manifest
 *    (chunk_ids/chunk_count, product_count, duplicate ids): a
 *    missing or malformed chunk throws [CatalogueIncompleteException]
 *    so the caller keeps the catalogue already on screen and shows
 *    an honest error instead of silently selling from a partial
 *    snapshot. Chunk version stamps are NOT checked: unchanged
 *    chunks legitimately keep older stamps (publisher hash plan).
 */
class CatalogueIncompleteException(message: String) :
    IllegalStateException(message)

object CatalogueParser {

    private const val MAX_CHUNKS = 100_000

    @Suppress("UNCHECKED_CAST")
    fun manifestOf(root: Map<String, Any?>): Map<String, Any?> =
        (root["manifest"] as? Map<String, Any?>) ?: root

    @Suppress("UNCHECKED_CAST")
    private fun profileOf(
        root: Map<String, Any?>,
        manifest: Map<String, Any?>,
    ): Map<String, Any?> =
        (root["profile"] as? Map<String, Any?>)
            ?: (manifest["profile"] as? Map<String, Any?>)
            ?: emptyMap()

    /**
     * The chunk doc ids the manifest promises, in order. Throws when
     * the manifest carries no usable chunk list — reading the whole
     * chunks collection instead could pick up stale orphan chunks
     * from an older, larger publish.
     */
    fun chunkIds(manifest: Map<String, Any?>): List<String> {
        val rawIds = manifest["chunk_ids"]
        if (rawIds != null) {
            val ids = (rawIds as? List<*>)?.map {
                MerchandisingParser.cleanString(it)
                    ?: throw CatalogueIncompleteException(
                        "Catalogue update is incomplete (bad chunk list). " +
                            "Please try again in a moment."
                    )
            } ?: throw CatalogueIncompleteException(
                "Catalogue update is incomplete (bad chunk list). " +
                    "Please try again in a moment."
            )
            if (ids.isEmpty() || ids.distinct().size != ids.size) {
                throw CatalogueIncompleteException(
                    "Catalogue update is incomplete (bad chunk list). " +
                        "Please try again in a moment."
                )
            }
            return ids
        }
        val count = integralOf(manifest["chunk_count"])
            ?: throw CatalogueIncompleteException(
                "Catalogue update is incomplete (no chunk count). " +
                    "Please try again in a moment."
            )
        if (count < 0 || count > MAX_CHUNKS) {
            throw CatalogueIncompleteException(
                "Catalogue update is incomplete (bad chunk count). " +
                    "Please try again in a moment."
            )
        }
        return (0 until count).map { "chunk-%03d".format(it) }
    }

    /**
     * Assembles a catalogue from the manifest doc [root] and the
     * chunk docs fetched for [chunkIds] (null = doc missing).
     * Throws [CatalogueIncompleteException] on any shortfall; the
     * caller must keep the previous catalogue, never a partial one.
     */
    fun parse(
        root: Map<String, Any?>,
        chunkDocs: List<Map<String, Any?>?>,
    ): Catalogue {
        if (root.isEmpty()) {
            throw CatalogueIncompleteException(
                "The pharmacy catalogue is not published yet. " +
                    "Please try again later or call the pharmacy."
            )
        }
        val manifest = manifestOf(root)
        val expected = chunkIds(manifest)
        if (chunkDocs.size != expected.size || chunkDocs.any { it == null }) {
            val got = chunkDocs.count { it != null }
            throw CatalogueIncompleteException(
                "Catalogue update is incomplete ($got of " +
                    "${expected.size} parts received). " +
                    "Please try again in a moment."
            )
        }
        var rawRows = 0
        val products = mutableListOf<Product>()
        for ((index, chunk) in chunkDocs.withIndex()) {
            val rows = chunk!!["products"] as? List<*>
                ?: throw CatalogueIncompleteException(
                    "Catalogue update is incomplete (part " +
                        "${index + 1} of ${expected.size} is damaged). " +
                        "Please try again in a moment."
                )
            rawRows += rows.size
            rows.forEach { row ->
                @Suppress("UNCHECKED_CAST")
                (row as? Map<String, Any?>)?.let { parseProduct(it) }
                    ?.let { products += it }
            }
        }
        val productCount = manifest["product_count"]?.let {
            integralOf(it) ?: throw CatalogueIncompleteException(
                "Catalogue update is incomplete (bad product count). " +
                    "Please try again in a moment."
            )
        }
        if (productCount != null && rawRows != productCount) {
            throw CatalogueIncompleteException(
                "Catalogue update is incomplete ($rawRows of " +
                    "$productCount medicines received). " +
                    "Please try again in a moment."
            )
        }
        val duplicate = products.groupBy { it.id }
            .entries.firstOrNull { it.value.size > 1 }?.key
        if (duplicate != null) {
            throw CatalogueIncompleteException(
                "Catalogue update is incomplete (mixed parts). " +
                    "Please try again in a moment."
            )
        }
        val profileMap = profileOf(root, manifest)
        return Catalogue(
            version = MerchandisingParser.cleanString(
                manifest["version"] ?: manifest["catalogue_version"]
            ) ?: "",
            profile = parseProfile(profileMap, root, manifest),
            products = products.sortedWith(
                compareByDescending<Product> { it.available }
                    .thenBy { it.name.lowercase() }
            ),
            deals = DealsParser.parse(profileMap, manifest, root),
        )
    }

    fun parseProduct(row: Map<String, Any?>): Product? {
        val id = DealsParser.cleanId(row["id"]) ?: return null
        val name = MerchandisingParser.cleanString(row["name"]) ?: return null
        val options = (row["sell_options"] as? List<*>).orEmpty()
            .mapNotNull { raw ->
                @Suppress("UNCHECKED_CAST")
                val opt = raw as? Map<String, Any?> ?: return@mapNotNull null
                val kind = MerchandisingParser.cleanString(opt["kind"])
                    ?.lowercase()?.takeIf { it == "unit" || it == "pack" }
                    ?: return@mapNotNull null
                // Zero/negative/non-finite price never sells.
                val price = DealsParser.numberOf(opt["price"])
                    ?.takeIf { it.isFinite() && it > 0 }
                    ?: return@mapNotNull null
                SellOption(
                    kind = kind,
                    label = MerchandisingParser.cleanString(opt["label"])
                        ?: if (kind == "pack") "Pack" else "Unit",
                    price = price,
                )
            }
            .distinctBy { it.kind }
        return Product(
            id = id,
            name = name,
            formulation = MerchandisingParser.cleanString(row["formulation"]) ?: "",
            packLabel = MerchandisingParser.cleanString(row["pack_label"]) ?: "",
            brand = MerchandisingParser.cleanString(row["brand"]) ?: "",
            category = MerchandisingParser.cleanString(row["category"]) ?: "",
            sellOptions = options,
            // Only the exact published "available" sells, and only
            // with a valid price; unknown/missing is not available.
            available = MerchandisingParser.cleanString(row["availability"])
                ?.lowercase() == "available" && options.isNotEmpty(),
            imageUrl = MerchandisingParser.cleanString(
                row["image_url"] ?: row["imageUrl"] ?: row["image"]
            )?.takeIf {
                it.startsWith("http://") || it.startsWith("https://")
            } ?: "",
            mrpPackPrice = positiveMoney(
                row["mrp_pack_price"] ?: row["mrpPackPrice"]
            ),
            mrpUnitPrice = positiveMoney(
                row["mrp_unit_price"] ?: row["mrpUnitPrice"]
            ),
            packUnits = integralOf(
                row["pack_units"] ?: row["packUnits"] ?: row["units_per_pack"]
            )?.takeIf { it in 1..100_000 },
            // Fail-safe: only an explicit Boolean false clears the
            // prescription gate (publisher always sends a Boolean).
            requiresPrescription = row["requires_prescription"] != false,
        )
    }

    fun parseProfile(
        map: Map<String, Any?>,
        root: Map<String, Any?> = emptyMap(),
        manifest: Map<String, Any?> = emptyMap(),
    ): ShopProfile {
        // Published profile (desktop customerAppPublisher.shopProfile).
        @Suppress("UNCHECKED_CAST")
        val hours = (map["hours"] as? Map<String, Any?>) ?: emptyMap()
        fun str(vararg keys: String): String =
            keys.firstNotNullOfOrNull { MerchandisingParser.cleanString(map[it]) } ?: ""
        return ShopProfile(
            name = str("name").ifBlank { "City Pharmacy" },
            tagline = str("tagline"),
            phone = str("phone", "phone_number"),
            whatsappPhone = str("whatsapp_phone", "whatsapp"),
            address = str("address"),
            licenseNumber = str("license_number", "licence_number"),
            openTime = MerchandisingParser.cleanString(
                hours["open_time"] ?: map["open_time"] ?: map["shop_open_time"]
            ) ?: "",
            closeTime = MerchandisingParser.cleanString(
                hours["close_time"] ?: map["close_time"] ?: map["shop_close_time"]
            ) ?: "",
            openNow = map["open_now"] as? Boolean,
            // Published settings values only — no hardcoded defaults.
            // Absent/invalid/non-finite stays null; a published 0 fee
            // is a real FREE delivery, 0 threshold/minimum means none.
            deliveryFee = DealsParser.numberOf(map["delivery_fee"])
                ?.takeIf { it.isFinite() && it >= 0 },
            freeDeliveryAbove = positiveMoney(map["free_delivery_above"]),
            minimumOrder = positiveMoney(
                map["minimum_order"] ?: map["min_order"]
            ),
            deliveryAreasNote = str("delivery_areas_note", "delivery_areas"),
            // Fail-safe: only an explicit Boolean true opens a
            // fulfilment path or ordering itself.
            pickupEnabled = map["pickup_enabled"] == true,
            deliveryEnabled = map["delivery_enabled"] == true,
            orderingEnabled = map["ordering_enabled"] == true,
            pharmacistHours = pharmacistHoursOf(map),
            googleReviewUrl = str(
                "google_review_url", "googleReviewUrl", "review_url",
            ).takeIf { it.startsWith("https://") } ?: "",
            latitude = DealsParser.numberOf(map["latitude"] ?: map["shop_latitude"])
                ?.takeIf { it.isFinite() && it in -90.0..90.0 },
            longitude = DealsParser.numberOf(map["longitude"] ?: map["shop_longitude"])
                ?.takeIf { it.isFinite() && it in -180.0..180.0 },
            merchandising = MerchandisingParser.parse(map, manifest, root),
        )
    }

    /** pharmacist_hours may be a plain string or {label|open_time,close_time}. */
    private fun pharmacistHoursOf(map: Map<String, Any?>): String {
        MerchandisingParser.cleanString(map["pharmacist_hours"])?.let { return it }
        @Suppress("UNCHECKED_CAST")
        val hours = map["pharmacist_hours"] as? Map<String, Any?> ?: return ""
        MerchandisingParser.cleanString(hours["label"] ?: hours["hours"])
            ?.let { return it }
        val open = MerchandisingParser.cleanString(hours["open_time"]) ?: ""
        val close = MerchandisingParser.cleanString(hours["close_time"]) ?: ""
        return if (open.isNotBlank() && close.isNotBlank()) "$open – $close" else ""
    }

    private fun positiveMoney(value: Any?): Double? =
        DealsParser.numberOf(value)?.takeIf { it.isFinite() && it > 0 }

    /** Integral numbers only (Firestore Long / publisher Int). */
    private fun integralOf(value: Any?): Int? {
        val d = (value as? Number)?.toDouble() ?: return null
        if (!d.isFinite() || d != kotlin.math.floor(d)) return null
        if (d < Int.MIN_VALUE || d > Int.MAX_VALUE) return null
        return d.toInt()
    }
}
