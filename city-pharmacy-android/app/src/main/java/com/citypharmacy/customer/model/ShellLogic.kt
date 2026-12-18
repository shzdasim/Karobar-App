package com.citypharmacy.customer.model

import java.net.URLEncoder

/**
 * Pure navigation / guest-gate / onboarding decisions for the Phase 1
 * shell (HOME / DEALS / raised cart / PRESCRIPTION / USER + drawer).
 * Kept Android-free so the rules are unit-tested directly.
 *
 * Guest rule (Malik): browse, search, categories and cart need no login.
 * Login + WhatsApp-OTP verification is required only to order/checkout,
 * upload a prescription, or use account actions.
 */
enum class BottomTab { HOME, DEALS, CART, PRESCRIPTION, USER }

enum class InfoPage(val title: String) {
    FEEDBACK("Feedback"),
    OUR_SHOP("Our Shop"),
    FAQS("FAQs"),
    PRIVACY("Privacy Policy"),
    RETURN("Return Policy"),
    DELIVERY("Delivery Policy"),
    TERMS("Terms & Service"),
}

object ShellLogic {

    /** Screens a guest may open freely (names mirror ui.Screen). */
    val GUEST_ALLOWED = setOf(
        "HOME", "DEALS", "PRODUCTS", "PRODUCT_DETAIL", "CART", "PRESCRIPTION",
        "INFO", "FAVOURITES", "AUTH",
        // Saved addresses are local to the phone; guests may keep them.
        "ADDRESSES",
    )

    /** Screens that require a verified account. */
    val LOGIN_REQUIRED = setOf("CHECKOUT", "STATUS", "ORDERS")

    fun canOpenAsGuest(screenName: String): Boolean = screenName in GUEST_ALLOWED

    fun requiresLogin(screenName: String): Boolean = screenName in LOGIN_REQUIRED

    /** Where "Browse as guest" lands: the return screen if browsable, else HOME. */
    fun guestBrowseTarget(returnScreenName: String): String =
        if (canOpenAsGuest(returnScreenName) && returnScreenName != "AUTH") {
            returnScreenName
        } else {
            "HOME"
        }

    /** Which bottom tab lights up for a screen (null = none). */
    fun tabForScreen(screenName: String): BottomTab? = when (screenName) {
        "HOME", "PRODUCTS", "PRODUCT_DETAIL" -> BottomTab.HOME
        "DEALS" -> BottomTab.DEALS
        "CART", "CHECKOUT" -> BottomTab.CART
        "PRESCRIPTION" -> BottomTab.PRESCRIPTION
        "ACCOUNT", "STATUS", "ORDERS", "AUTH" -> BottomTab.USER
        else -> null // INFO, FAVOURITES
    }

    // ---- onboarding: 3 slides, first launch only, skippable ----

    const val ONBOARDING_SLIDES = 3

    fun shouldShowOnboarding(seen: Boolean): Boolean = !seen

    fun onboardingNext(current: Int): Int =
        (current + 1).coerceAtMost(ONBOARDING_SLIDES - 1)

    fun onboardingPrev(current: Int): Int = (current - 1).coerceAtLeast(0)

    fun isLastOnboardingSlide(current: Int): Boolean =
        current >= ONBOARDING_SLIDES - 1

    // ---- rotating search placeholder ----

    val SEARCH_TERMS = listOf(
        "Medicine", "Panadol", "Multivitamins", "Baby care", "Personal care",
    )

    fun searchPlaceholder(tick: Int): String =
        "Search for \"${SEARCH_TERMS[tick.mod(SEARCH_TERMS.size)]}\""

    // ---- shop contact links (only from the published profile) ----

    /** Digits-only international form for wa.me / tel:, or null if unusable. */
    fun internationalDigits(rawPhone: String): String? {
        val digits = rawPhone.filter { it.isDigit() }
        val intl = when {
            digits.startsWith("92") && digits.length >= 12 -> digits
            digits.startsWith("0") && digits.length >= 10 -> "92" + digits.drop(1)
            digits.length == 10 && digits.startsWith("3") -> "92$digits"
            else -> return null
        }
        return intl.takeIf { it.length in 11..15 }
    }

    fun whatsAppUrl(rawPhone: String, message: String = ""): String? {
        val digits = internationalDigits(rawPhone) ?: return null
        val base = "https://wa.me/$digits"
        return if (message.isBlank()) base
        else base + "?text=" + URLEncoder.encode(message, "UTF-8").replace("+", "%20")
    }

    fun telUrl(rawPhone: String): String? =
        internationalDigits(rawPhone)?.let { "tel:+$it" }
            ?: rawPhone.trim().takeIf { it.length >= 7 }?.let { "tel:$it" }
}
