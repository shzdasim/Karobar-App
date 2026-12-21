package com.citypharmacy.customer

import com.citypharmacy.customer.model.CatalogueIncompleteException
import com.citypharmacy.customer.model.CatalogueParser
import com.citypharmacy.customer.model.ShopProfile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Strict catalogue parser (2026-12-21 HIGH findings): unknown
 * availability is not available, the prescription gate clears only
 * on explicit Boolean false, bad prices never sell, ordering
 * booleans default false, and a missing/damaged chunk is an honest
 * error — never a silent partial catalogue. Fixtures mirror the
 * desktop publisher payload (customerAppPublisher.js).
 */
class CatalogueParserTest {

    private fun row(
        id: Any? = 1L,
        availability: Any? = "available",
        rx: Any? = false,
        options: Any? = listOf(
            mapOf("kind" to "unit", "label" to "1 unit", "price" to 50.0),
            mapOf("kind" to "pack", "label" to "Full pack (10 units)", "price" to 450.0),
        ),
        omit: Set<String> = emptySet(),
    ): Map<String, Any?> {
        val base = mutableMapOf<String, Any?>(
            "id" to id,
            "name" to "Panadol 500mg",
            "formulation" to "Tablet",
            "pack_label" to "Pack of 10",
            "brand" to "GSK",
            "category" to "Pain Relief",
            "image_url" to null,
            "price" to 50.0,
            "mrp_pack_price" to 450.0,
            "mrp_unit_price" to 50.0,
            "pack_units" to 10L,
            "availability" to availability,
            "requires_prescription" to rx,
            "sell_options" to options,
        )
        omit.forEach { base.remove(it) }
        return base
    }

    private fun root(
        chunkCount: Any? = 1L,
        productCount: Any? = 1L,
        profile: Map<String, Any?> = mapOf(
            "name" to "City Pharmacy",
            "ordering_enabled" to true,
            "pickup_enabled" to true,
            "delivery_enabled" to true,
            "delivery_fee" to 150.0,
        ),
        manifestExtra: Map<String, Any?> = emptyMap(),
        omitManifest: Set<String> = emptySet(),
    ): Map<String, Any?> {
        val manifest = mutableMapOf<String, Any?>(
            "v" to 1L,
            "version" to "cat-123",
            "product_count" to productCount,
            "chunk_count" to chunkCount,
        )
        manifest.putAll(manifestExtra)
        omitManifest.forEach { manifest.remove(it) }
        return mapOf("manifest" to manifest, "profile" to profile)
    }

    private fun chunk(vararg rows: Map<String, Any?>): Map<String, Any?> =
        mapOf("v" to 1L, "chunk_index" to 0L, "products" to rows.toList())

    // ------------------------------------------------ publisher shape

    @Test fun publisherPayloadParsesUnchanged() {
        val catalogue = CatalogueParser.parse(root(), listOf(chunk(row())))
        assertEquals("cat-123", catalogue.version)
        assertEquals(1, catalogue.products.size)
        val p = catalogue.products[0]
        assertEquals("1", p.id)
        assertTrue(p.available)
        assertFalse(p.requiresPrescription)
        assertEquals(2, p.sellOptions.size)
        assertEquals(50.0, p.displayPrice!!, 0.0)
        assertEquals(450.0, p.mrpPackPrice!!, 0.0)
        assertEquals(10, p.packUnits)
        assertTrue(catalogue.profile.orderingEnabled)
        assertTrue(catalogue.profile.pickupEnabled)
        assertTrue(catalogue.profile.deliveryEnabled)
    }

    @Test fun emptyPublishedCatalogueIsValid() {
        val catalogue = CatalogueParser.parse(
            root(chunkCount = 0L, productCount = 0L), emptyList(),
        )
        assertTrue(catalogue.products.isEmpty())
    }

    // ------------------------------------------------ availability

    @Test fun onlyExactAvailableSells() {
        assertTrue(CatalogueParser.parseProduct(row())!!.available)
        for (bad in listOf<Any?>(
            "not_available", "unknown", "", "null", null, true, 1L, "in_stock",
        )) {
            assertFalse(
                "availability=$bad must not sell",
                CatalogueParser.parseProduct(row(availability = bad))!!.available,
            )
        }
        assertFalse(
            CatalogueParser.parseProduct(
                row(omit = setOf("availability"))
            )!!.available,
        )
    }

    // ------------------------------------------------ prescription gate

    @Test fun prescriptionGateClearsOnlyOnExplicitFalse() {
        assertFalse(CatalogueParser.parseProduct(row(rx = false))!!.requiresPrescription)
        for (bad in listOf<Any?>(true, null, "false", "true", 0L, 1L, "")) {
            assertTrue(
                "requires_prescription=$bad must keep the gate",
                CatalogueParser.parseProduct(row(rx = bad))!!.requiresPrescription,
            )
        }
        assertTrue(
            CatalogueParser.parseProduct(
                row(omit = setOf("requires_prescription"))
            )!!.requiresPrescription,
        )
    }

    // ------------------------------------------------ prices

    @Test fun badPricesNeverSell() {
        for (price in listOf<Any?>(0.0, -5.0, Double.NaN, Double.POSITIVE_INFINITY, null, "abc")) {
            val p = CatalogueParser.parseProduct(
                row(options = listOf(mapOf("kind" to "unit", "price" to price)))
            )!!
            assertTrue("price=$price must drop the option", p.sellOptions.isEmpty())
            assertFalse("price=$price must not be available", p.available)
            assertNull(p.displayPrice)
        }
        // One bad option does not poison a valid sibling.
        val mixed = CatalogueParser.parseProduct(
            row(
                options = listOf(
                    mapOf("kind" to "unit", "price" to -1.0),
                    mapOf("kind" to "pack", "price" to 450.0),
                )
            )
        )!!
        assertEquals(listOf("pack"), mixed.sellOptions.map { it.kind })
        assertTrue(mixed.available)
        // Unknown sell kinds and duplicate kinds are refused/deduped.
        val kinds = CatalogueParser.parseProduct(
            row(
                options = listOf(
                    mapOf("kind" to "box", "price" to 10.0),
                    mapOf("kind" to "unit", "price" to 50.0),
                    mapOf("kind" to "unit", "price" to 1.0),
                )
            )
        )!!
        assertEquals(1, kinds.sellOptions.size)
        assertEquals(50.0, kinds.sellOptions[0].price, 0.0)
        // No-price listing (publisher sell_options=[]) is not orderable.
        val noPrice = CatalogueParser.parseProduct(row(options = emptyList<Any>()))!!
        assertFalse(noPrice.available)
        // Bad MRP values drop to null, never display.
        val badMrp = CatalogueParser.parseProduct(
            row() + mapOf(
                "mrp_pack_price" to -10.0,
                "mrp_unit_price" to Double.POSITIVE_INFINITY,
            )
        )!!
        assertNull(badMrp.mrpPackPrice)
        assertNull(badMrp.mrpUnitPrice)
    }

    // ------------------------------------------------ profile booleans

    @Test fun orderingBooleansDefaultFalse() {
        val missing = CatalogueParser.parseProfile(mapOf("name" to "City Pharmacy"))
        assertFalse(missing.orderingEnabled)
        assertFalse(missing.pickupEnabled)
        assertFalse(missing.deliveryEnabled)
        val garbage = CatalogueParser.parseProfile(
            mapOf(
                "ordering_enabled" to "true",
                "pickup_enabled" to 1L,
                "delivery_enabled" to null,
            )
        )
        assertFalse(garbage.orderingEnabled)
        assertFalse(garbage.pickupEnabled)
        assertFalse(garbage.deliveryEnabled)
        // Model defaults are fail-safe too.
        assertFalse(ShopProfile().orderingEnabled)
        assertFalse(ShopProfile().pickupEnabled)
        assertFalse(ShopProfile().deliveryEnabled)
    }

    // ------------------------------------------------ chunk completeness

    @Test fun missingChunkIsHonestErrorNotPartialCatalogue() {
        val e = assertThrows(CatalogueIncompleteException::class.java) {
            CatalogueParser.parse(
                root(chunkCount = 2L, productCount = 2L),
                listOf(chunk(row()), null),
            )
        }
        assertTrue(e.message!!.contains("1 of 2"))
    }

    @Test fun shortChunkListIsRefused() {
        assertThrows(CatalogueIncompleteException::class.java) {
            CatalogueParser.parse(
                root(chunkCount = 2L, productCount = 2L),
                listOf(chunk(row())),
            )
        }
    }

    @Test fun damagedChunkIsRefused() {
        assertThrows(CatalogueIncompleteException::class.java) {
            CatalogueParser.parse(
                root(),
                listOf(mapOf("chunk_index" to 0L, "products" to "oops")),
            )
        }
        assertThrows(CatalogueIncompleteException::class.java) {
            CatalogueParser.parse(root(), listOf(mapOf("chunk_index" to 0L)))
        }
    }

    @Test fun productCountMismatchIsRefused() {
        // Chunk doc exists but is truncated vs the manifest promise.
        val e = assertThrows(CatalogueIncompleteException::class.java) {
            CatalogueParser.parse(
                root(productCount = 5L), listOf(chunk(row())),
            )
        }
        assertTrue(e.message!!.contains("1 of 5"))
    }

    @Test fun duplicateProductIdsAreRefused() {
        assertThrows(CatalogueIncompleteException::class.java) {
            CatalogueParser.parse(
                root(chunkCount = 2L, productCount = 2L),
                listOf(chunk(row(id = 7L)), chunk(row(id = 7L))),
            )
        }
    }

    @Test fun manifestWithoutChunkInfoIsRefused() {
        assertThrows(CatalogueIncompleteException::class.java) {
            CatalogueParser.chunkIds(
                CatalogueParser.manifestOf(
                    root(omitManifest = setOf("chunk_count"))
                )
            )
        }
        for (bad in listOf<Any?>(-1L, 1.5, "2", null, 100_001L)) {
            assertThrows(CatalogueIncompleteException::class.java) {
                CatalogueParser.chunkIds(mapOf("chunk_count" to bad))
            }
        }
        assertEquals(
            listOf("chunk-000", "chunk-001"),
            CatalogueParser.chunkIds(mapOf("chunk_count" to 2L)),
        )
    }

    @Test fun chunkIdsListIsValidated() {
        assertEquals(
            listOf("a", "b"),
            CatalogueParser.chunkIds(mapOf("chunk_ids" to listOf("a", "b"))),
        )
        for (bad in listOf<Any?>(
            emptyList<String>(), listOf("a", "a"), listOf("a", ""), "chunk-000",
        )) {
            assertThrows(CatalogueIncompleteException::class.java) {
                CatalogueParser.chunkIds(mapOf("chunk_ids" to bad))
            }
        }
    }

    @Test fun unpublishedCatalogueIsHonestError() {
        assertThrows(CatalogueIncompleteException::class.java) {
            CatalogueParser.parse(emptyMap(), emptyList())
        }
    }
}
