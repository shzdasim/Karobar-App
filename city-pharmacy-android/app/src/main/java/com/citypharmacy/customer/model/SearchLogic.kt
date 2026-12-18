package com.citypharmacy.customer.model

/**
 * Phase 2 search / category / product-detail rules (DVAGO pattern, City
 * data). Pure and Android-free so every rule is unit-tested.
 *
 * Locked rule carried through: stock quantity is never shown or sent —
 * only Available / Not Available. Sorting by "availability" puts
 * available first; it never exposes a count.
 */
enum class SortOption(val label: String) {
    RELEVANCE("Relevant"),
    NAME("Name A–Z"),
    PRICE_LOW("Price: low first"),
    PRICE_HIGH("Price: high first"),
    AVAILABILITY("Available first"),
}

object SearchLogic {

    const val MAX_RECENT = 8
    const val MAX_SUGGESTIONS = 6
    const val MAX_RELATED = 8

    private fun norm(s: String): String = s.trim().lowercase()

    /** Every searchable field — name, generic (formulation), brand, category. */
    private fun fields(p: Product): List<String> =
        listOf(p.name, p.formulation, p.brand, p.category)

    fun matches(p: Product, query: String): Boolean {
        val q = norm(query)
        if (q.isEmpty()) return true
        // Every typed word must appear somewhere (e.g. "panadol 500").
        val hay = fields(p).joinToString(" ").lowercase()
        return q.split(Regex("\\s+")).all { it in hay }
    }

    /** Relevance: name-prefix beats name-contains beats other fields. */
    private fun rank(p: Product, query: String): Int {
        val q = norm(query)
        if (q.isEmpty()) return 0
        val name = p.name.lowercase()
        return when {
            name.startsWith(q) -> 0
            q in name -> 1
            fields(p).any { q in it.lowercase() } -> 2
            else -> 3
        }
    }

    fun filter(
        products: List<Product>,
        query: String = "",
        category: String = "All",
        brand: String = "All",
        sort: SortOption = SortOption.RELEVANCE,
    ): List<Product> {
        val filtered = products.filter { p ->
            (category == "All" || p.category.equals(category, ignoreCase = true)) &&
                (brand == "All" || p.brand.equals(brand, ignoreCase = true)) &&
                matches(p, query)
        }
        return when (sort) {
            SortOption.RELEVANCE -> filtered.sortedWith(
                compareBy({ rank(it, query) }, { !it.available }, { it.name.lowercase() })
            )
            SortOption.NAME -> filtered.sortedBy { it.name.lowercase() }
            SortOption.PRICE_LOW -> filtered.sortedWith(
                compareBy({ it.displayPrice ?: Double.MAX_VALUE }, { it.name.lowercase() })
            )
            SortOption.PRICE_HIGH -> filtered.sortedWith(
                compareByDescending<Product> { it.displayPrice ?: -1.0 }
                    .thenBy { it.name.lowercase() }
            )
            SortOption.AVAILABILITY -> filtered.sortedWith(
                compareBy({ !it.available }, { it.name.lowercase() })
            )
        }
    }

    /**
     * Live suggestions while typing: matching products (best first),
     * de-duplicated by name. Tapping one opens its detail page.
     */
    fun suggestions(
        products: List<Product>,
        query: String,
        limit: Int = MAX_SUGGESTIONS,
    ): List<Product> {
        if (norm(query).length < 2) return emptyList()
        return filter(products, query = query)
            .distinctBy { it.name.lowercase() }
            .take(limit)
    }

    /** Brands present in the current category (for the brand filter row). */
    fun brands(products: List<Product>, category: String = "All"): List<String> =
        products
            .filter { category == "All" || it.category.equals(category, ignoreCase = true) }
            .map { it.brand.trim() }
            .filter { it.isNotEmpty() }
            .distinctBy { it.lowercase() }
            .sortedBy { it.lowercase() }

    /** Same-category related products for the detail page (never itself). */
    fun related(
        product: Product,
        products: List<Product>,
        limit: Int = MAX_RELATED,
    ): List<Product> {
        if (product.category.isBlank()) return emptyList()
        return products
            .filter {
                it.id != product.id &&
                    it.category.equals(product.category, ignoreCase = true)
            }
            .sortedWith(compareBy({ !it.available }, { it.name.lowercase() }))
            .take(limit)
    }

    // ---- recent searches (persisted by the ViewModel) ----

    /** Newest first, case-insensitive de-dupe, capped. Blank is ignored. */
    fun addRecent(recents: List<String>, query: String): List<String> {
        val q = query.trim()
        if (q.length < 2) return recents
        return (listOf(q) + recents.filterNot { it.equals(q, ignoreCase = true) })
            .take(MAX_RECENT)
    }

    /** One search per line; newlines inside a query are flattened. */
    fun encodeRecents(recents: List<String>): String =
        recents.joinToString("\n") { it.replace("\n", " ").trim() }

    fun decodeRecents(raw: String?): List<String> =
        raw.orEmpty().lines().map { it.trim() }
            .filter { it.length >= 2 }
            .distinctBy { it.lowercase() }
            .take(MAX_RECENT)
}
