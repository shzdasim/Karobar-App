package com.citypharmacy.customer

import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.SearchLogic
import com.citypharmacy.customer.model.SellOption
import com.citypharmacy.customer.model.SortOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Phase 2 search/category/detail rules. */
class SearchLogicTest {

    private fun p(
        id: String, name: String, brand: String = "", category: String = "",
        formulation: String = "", price: Double = 10.0, available: Boolean = true,
    ) = Product(
        id = id, name = name, brand = brand, category = category,
        formulation = formulation, available = available,
        sellOptions = listOf(SellOption("unit", "per unit", price)),
    )

    private val catalogue = listOf(
        p("1", "Panadol Extra", "GSK", "Pain Relief", "Paracetamol", 5.0),
        p("2", "Panadol CF", "GSK", "Cold & Flu", "Paracetamol", 8.0),
        p("3", "Brufen 400mg", "Abbott", "Pain Relief", "Ibuprofen", 12.0),
        p("4", "Calpol Syrup", "GSK", "Baby Care", "Paracetamol", 150.0, available = false),
        p("5", "Augmentin 625mg", "GSK", "Antibiotics", "Amoxicillin", 40.0),
    )

    @Test fun searchMatchesNameGenericBrandCategory() {
        assertEquals(2, SearchLogic.filter(catalogue, query = "panadol").size)
        assertEquals(3, SearchLogic.filter(catalogue, query = "paracetamol").size)
        assertEquals(4, SearchLogic.filter(catalogue, query = "gsk").size)
        assertEquals(2, SearchLogic.filter(catalogue, query = "pain").size)
    }

    @Test fun everyTypedWordMustMatch() {
        assertEquals(
            listOf("1"),
            SearchLogic.filter(catalogue, query = "panadol extra").map { it.id },
        )
        assertTrue(SearchLogic.filter(catalogue, query = "panadol syrup").isEmpty())
    }

    @Test fun categoryAndBrandFiltersCombine() {
        assertEquals(
            listOf("1"),
            SearchLogic.filter(catalogue, category = "Pain Relief", brand = "GSK").map { it.id },
        )
        assertEquals(
            listOf("Abbott", "GSK"),
            SearchLogic.brands(catalogue, "Pain Relief"),
        )
    }

    @Test fun sorts() {
        assertEquals(
            listOf("5", "3", "4", "2", "1"),
            SearchLogic.filter(catalogue, sort = SortOption.NAME).map { it.id },
        )
        assertEquals(
            "1",
            SearchLogic.filter(catalogue, sort = SortOption.PRICE_LOW).first().id,
        )
        assertEquals(
            "4",
            SearchLogic.filter(catalogue, sort = SortOption.PRICE_HIGH).first().id,
        )
        // Available first: the one not-available product goes last.
        assertEquals(
            "4",
            SearchLogic.filter(catalogue, sort = SortOption.AVAILABILITY).last().id,
        )
    }

    @Test fun suggestionsNeedTwoCharsAndCap() {
        assertTrue(SearchLogic.suggestions(catalogue, "p").isEmpty())
        assertEquals(2, SearchLogic.suggestions(catalogue, "pan").size)
        assertTrue(SearchLogic.suggestions(catalogue, "zz").isEmpty())
    }

    @Test fun relatedSameCategoryNeverItself() {
        val related = SearchLogic.related(catalogue[0], catalogue)
        assertEquals(listOf("3"), related.map { it.id })
        assertTrue(SearchLogic.related(p("9", "X"), catalogue).isEmpty())
    }

    @Test fun recentsNewestFirstDedupedCapped() {
        var recents = emptyList<String>()
        recents = SearchLogic.addRecent(recents, "Panadol")
        recents = SearchLogic.addRecent(recents, "brufen")
        recents = SearchLogic.addRecent(recents, "PANADOL")
        assertEquals(listOf("PANADOL", "brufen"), recents)
        assertEquals(recents, SearchLogic.addRecent(recents, "x"))
        repeat(12) { recents = SearchLogic.addRecent(recents, "term$it") }
        assertEquals(SearchLogic.MAX_RECENT, recents.size)
    }

    @Test fun recentsEncodeDecodeRoundTrip() {
        val recents = listOf("Panadol Extra", "brufen")
        assertEquals(recents, SearchLogic.decodeRecents(SearchLogic.encodeRecents(recents)))
        assertTrue(SearchLogic.decodeRecents(null).isEmpty())
        assertTrue(SearchLogic.decodeRecents("").isEmpty())
    }
}
