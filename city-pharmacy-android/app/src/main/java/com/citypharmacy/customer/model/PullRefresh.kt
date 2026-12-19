package com.citypharmacy.customer.model

/**
 * Pull-to-refresh decisions (Malik, 2026-12-19): pulling down on any
 * main screen reloads live data from the pharmacy instead of forcing
 * a close/restart. Pure and Android-free so the rules are unit-tested
 * directly; the ViewModel executes the plan against Firestore.
 *
 * A refresh NEVER discards the customer's own work: cart lines keep
 * their quantity, the search query / category / brand / sort stay,
 * checkout form fields and prescription attachments are untouched
 * (they live outside the catalogue), and scroll position is kept by
 * the UI because the screen is never recreated — only its data is
 * swapped underneath it.
 */
enum class RefreshTarget {
    /** Manifest + chunks from the server: medicines, prices,
     *  availability, deals, banners, shop profile/settings. */
    CATALOGUE,

    /** Every placed order's status doc, re-read from the server,
     *  with the live listeners re-attached afterwards. */
    ORDERS,

    /** The account claims (force-refreshed token) + saved profile. */
    ACCOUNT,
}

object PullRefreshLogic {

    /**
     * What a pull on [screenName] (names mirror ui.Screen) reloads.
     * AUTH is the one screen with no pull-to-refresh: it is a form
     * (login / WhatsApp OTP code entry) with nothing to reload, and a
     * pull gesture must never disturb a half-typed code. Unknown
     * screens get no refresh rather than a guessed one.
     */
    fun planFor(screenName: String): Set<RefreshTarget> = when (screenName) {
        // Catalogue-driven screens: medicines, deals, banners and the
        // published shop settings all arrive in the catalogue load.
        "DEALS", "PRODUCTS", "PRODUCT_DETAIL",
        "CART", "CHECKOUT", "PRESCRIPTION", "INFO", "FAVOURITES",
        "ADDRESSES",
        -> setOf(RefreshTarget.CATALOGUE)

        // Home also shows the in-progress order card, so its pull
        // re-reads order status too (no orders = nothing to fetch).
        "HOME" -> setOf(RefreshTarget.CATALOGUE, RefreshTarget.ORDERS)

        // Order screens also re-read the catalogue so reorder prices
        // and the shop profile (review link, hours) are current.
        "ORDERS", "STATUS" ->
            setOf(RefreshTarget.CATALOGUE, RefreshTarget.ORDERS)

        // Profile/User: account + profile, plus catalogue (shop
        // profile shown on tiles / Our Shop) and order statuses.
        "ACCOUNT" -> setOf(
            RefreshTarget.CATALOGUE,
            RefreshTarget.ORDERS,
            RefreshTarget.ACCOUNT,
        )

        else -> emptySet()
    }

    fun isRefreshable(screenName: String): Boolean =
        planFor(screenName).isNotEmpty()

    /** Every screen the customer can pull to refresh (for tests/docs). */
    val REFRESHABLE_SCREENS = setOf(
        "HOME", "DEALS", "PRODUCTS", "PRODUCT_DETAIL", "CART",
        "CHECKOUT", "PRESCRIPTION", "STATUS", "ORDERS", "ADDRESSES",
        "ACCOUNT", "INFO", "FAVOURITES",
    )

    /**
     * Re-price/re-describe the cart from a freshly loaded catalogue
     * WITHOUT losing anything the customer chose: quantity and sell
     * kind are preserved, a line whose product vanished from the
     * catalogue is kept exactly as it was (the pharmacy confirms the
     * final items anyway — silently deleting a line on refresh would
     * be data loss), and a line whose kind vanished keeps its old
     * option under the fresh product. Availability flips are picked
     * up from the fresh product so the cart warning stays truthful.
     */
    fun reconcileCart(
        cart: List<CartLine>,
        catalogue: Catalogue,
    ): List<CartLine> {
        if (cart.isEmpty() || catalogue.products.isEmpty()) return cart
        val byId = catalogue.productsById
        return cart.map { line ->
            val fresh = byId[line.product.id] ?: return@map line
            val freshOption = fresh.sellOptions.firstOrNull {
                it.kind.equals(line.option.kind, ignoreCase = true)
            } ?: line.option
            line.copy(product = fresh, option = freshOption)
        }
    }

    /**
     * Keep the chosen category across a refresh; fall back to "All"
     * only when the pharmacy no longer publishes that category, so
     * the Medicines screen never strands the customer on an empty
     * filter they cannot see the reason for.
     */
    fun reconcileCategory(category: String, categories: List<String>): String =
        if (category == "All" || category in categories) category else "All"

    /** Same rule for the brand filter ("All" = every brand). */
    fun reconcileBrand(brand: String, brands: List<String>): String =
        if (brand == "All" || brand in brands) brand else "All"

    /**
     * Order keys a refresh must re-read: every locally placed order
     * plus the last/selected order even if it is not in the history
     * list (e.g. placed before history existed), de-duplicated.
     */
    fun orderKeysToRefresh(
        placedOrderKeys: List<String>,
        selectedOrderKey: String?,
        lastOrderKey: String?,
    ): List<String> =
        (placedOrderKeys + listOfNotNull(selectedOrderKey, lastOrderKey))
            .filter { it.isNotBlank() }
            .distinct()

    /**
     * Merge a freshly read account over the one on screen: fresh
     * values win, but a blank fresh name/email/phone never wipes a
     * known one (profile hydration fills those from Firestore, and a
     * claims-only read must not blank them mid-refresh). Verification
     * is monotonic within a session: once verified, a refresh that
     * momentarily reads unverified claims does not un-verify.
     */
    fun mergeAccount(
        current: CustomerAccount?,
        fresh: CustomerAccount?,
    ): CustomerAccount? {
        if (fresh == null) return current
        if (current == null || current.uid != fresh.uid) return fresh
        return fresh.copy(
            name = fresh.name.ifBlank { current.name },
            phoneE164 = fresh.phoneE164.ifBlank { current.phoneE164 },
            email = fresh.email.ifBlank { current.email },
            phoneVerified = fresh.phoneVerified || current.phoneVerified,
        )
    }

    /**
     * Honest outcome wording: a refresh that fetched nothing because
     * the network failed says so and keeps the old data on screen;
     * a partial success (catalogue in, one order failed) is not
     * reported as a failure.
     */
    fun failureMessage(
        attempted: Set<RefreshTarget>,
        succeeded: Set<RefreshTarget>,
    ): String? = when {
        attempted.isEmpty() -> null
        succeeded.isNotEmpty() -> null
        else -> "Could not refresh just now — check your internet " +
            "and pull down again. Showing the last loaded information."
    }
}
