package com.citypharmacy.customer

import com.citypharmacy.customer.model.BottomTab
import com.citypharmacy.customer.model.MerchandisingParser
import com.citypharmacy.customer.model.ShellLogic
import com.citypharmacy.customer.model.ShopProfile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Phase 1 shell rules: bottom-nav mapping, guest gate (browse free,
 * login only to order/upload/account), onboarding once-only, tolerant
 * merchandising/banner parsing, honest default hero, contact links.
 */
class Phase1ShellTest {

    // ---- bottom nav ----

    @Test fun bottomNavMapping() {
        assertEquals(BottomTab.HOME, ShellLogic.tabForScreen("HOME"))
        assertEquals(BottomTab.HOME, ShellLogic.tabForScreen("PRODUCTS"))
        assertEquals(BottomTab.DEALS, ShellLogic.tabForScreen("DEALS"))
        assertEquals(BottomTab.CART, ShellLogic.tabForScreen("CART"))
        assertEquals(BottomTab.CART, ShellLogic.tabForScreen("CHECKOUT"))
        assertEquals(BottomTab.PRESCRIPTION, ShellLogic.tabForScreen("PRESCRIPTION"))
        assertEquals(BottomTab.USER, ShellLogic.tabForScreen("ACCOUNT"))
        assertEquals(BottomTab.USER, ShellLogic.tabForScreen("STATUS"))
        assertNull(ShellLogic.tabForScreen("INFO"))
        assertNull(ShellLogic.tabForScreen("FAVOURITES"))
    }

    // ---- guest gate ----

    @Test fun guestsBrowseSearchAndCartFreely() {
        listOf(
            "HOME", "DEALS", "PRODUCTS", "CART", "PRESCRIPTION",
            "INFO", "FAVOURITES",
        ).forEach { assertTrue(it, ShellLogic.canOpenAsGuest(it)) }
    }

    @Test fun checkoutAndOrderStatusRequireLogin() {
        assertTrue(ShellLogic.requiresLogin("CHECKOUT"))
        assertTrue(ShellLogic.requiresLogin("STATUS"))
        assertFalse(ShellLogic.canOpenAsGuest("CHECKOUT"))
        assertFalse(ShellLogic.requiresLogin("CART"))
        assertFalse(ShellLogic.requiresLogin("HOME"))
    }

    @Test fun browseAsGuestReturnsToBrowsableScreenOnly() {
        assertEquals("CART", ShellLogic.guestBrowseTarget("CART"))
        assertEquals("HOME", ShellLogic.guestBrowseTarget("CHECKOUT"))
        assertEquals("HOME", ShellLogic.guestBrowseTarget("AUTH"))
        assertEquals("HOME", ShellLogic.guestBrowseTarget("STATUS"))
    }

    // ---- onboarding once-only ----

    @Test fun onboardingShowsOnlyUntilSeen() {
        assertTrue(ShellLogic.shouldShowOnboarding(seen = false))
        assertFalse(ShellLogic.shouldShowOnboarding(seen = true))
    }

    @Test fun onboardingPrevNextClamp() {
        assertEquals(1, ShellLogic.onboardingNext(0))
        assertEquals(2, ShellLogic.onboardingNext(1))
        assertEquals(2, ShellLogic.onboardingNext(2))
        assertEquals(0, ShellLogic.onboardingPrev(0))
        assertEquals(1, ShellLogic.onboardingPrev(2))
        assertTrue(ShellLogic.isLastOnboardingSlide(2))
        assertFalse(ShellLogic.isLastOnboardingSlide(1))
        assertEquals(3, ShellLogic.ONBOARDING_SLIDES)
    }

    @Test fun rotatingSearchPlaceholderCycles() {
        assertEquals(
            "Search for \"Medicine\"",
            ShellLogic.searchPlaceholder(0),
        )
        assertEquals(
            ShellLogic.searchPlaceholder(0),
            ShellLogic.searchPlaceholder(ShellLogic.SEARCH_TERMS.size),
        )
    }

    // ---- merchandising parsing ----

    @Test fun parsesCanonicalMerchandising() {
        val profile = mapOf<String, Any?>(
            "merchandising" to mapOf(
                "banners" to listOf(
                    mapOf(
                        "title" to "Vitamins week",
                        "subtitle" to "Selected brands",
                        "percent_off" to 10,
                        "category" to "Vitamins",
                    ),
                ),
                "promise_text" to "Delivered today, checked by our pharmacist",
                "category_order" to listOf("Vitamins", "Medicine"),
            ),
        )
        val parsed = MerchandisingParser.parse(profile)
        assertEquals(1, parsed.banners.size)
        assertEquals("Vitamins week", parsed.banners[0].title)
        assertEquals(10, parsed.banners[0].percentOff)
        assertEquals("Vitamins", parsed.banners[0].category)
        assertEquals(
            "Delivered today, checked by our pharmacist",
            parsed.promiseText,
        )
        assertEquals(listOf("Vitamins", "Medicine"), parsed.categoryOrder)
    }

    @Test fun parsesAliasKeysAtTopLevel() {
        val root = mapOf<String, Any?>(
            "hero_banners" to listOf(
                mapOf(
                    "heading" to "Baby care days",
                    "description" to "Essentials for little ones",
                    "discount_percent" to "15%",
                    "category_name" to "Baby Care",
                    "image" to "https://example.invalid/banner.png",
                    "button_text" to "Shop baby",
                ),
            ),
            "delivery_promise" to "Same-day local delivery",
            "categoryOrder" to listOf(
                mapOf("name" to "Baby Care"),
                "Medicine",
            ),
        )
        val parsed = MerchandisingParser.parse(root)
        assertEquals("Baby care days", parsed.banners[0].title)
        assertEquals(15, parsed.banners[0].percentOff)
        assertEquals("Baby Care", parsed.banners[0].category)
        assertEquals("Shop baby", parsed.banners[0].cta)
        assertEquals("Same-day local delivery", parsed.promiseText)
        assertEquals(listOf("Baby Care", "Medicine"), parsed.categoryOrder)
    }

    @Test fun missingOrBrokenMerchandisingIsHonestEmpty() {
        assertTrue(MerchandisingParser.parse(null, emptyMap()).banners.isEmpty())
        val broken = mapOf<String, Any?>(
            "banners" to listOf(
                mapOf("title" to "", "subtitle" to null),
                "not-a-map",
                mapOf("title" to "Real", "percent_off" to 500),
            ),
        )
        val parsed = MerchandisingParser.parse(broken)
        assertEquals(1, parsed.banners.size)
        assertEquals("Real", parsed.banners[0].title)
        assertNull("absurd percent dropped", parsed.banners[0].percentOff)
    }

    @Test fun defaultHeroUsesOnlyPublishedProfileFacts() {
        val slides = MerchandisingParser.defaultBanners(
            ShopProfile(
                name = "City Pharmacy",
                deliveryFee = 150.0,
                freeDeliveryAbove = 2500.0,
                orderingEnabled = true,
            ),
        )
        assertTrue(slides.isNotEmpty())
        assertTrue(slides.none { it.percentOff != null })
        assertTrue(slides.any { it.subtitle.contains("Rs 150") })
        assertTrue(slides.any { it.subtitle.contains("Rs 2500") })

        val paused = MerchandisingParser.defaultBanners(
            ShopProfile(orderingEnabled = false),
        )
        assertEquals("Online ordering is paused", paused[0].title)
    }

    @Test fun categoryOrderPutsPublishedFirst() {
        val ordered = MerchandisingParser.orderedCategories(
            listOf("Medicine", "Vitamins", "Baby Care"),
            listOf("Vitamins", "Baby Care"),
        )
        assertEquals(listOf("Vitamins", "Baby Care", "Medicine"), ordered)
    }

    // ---- contact links ----

    @Test fun whatsAppLinkNormalizesPkNumbers() {
        assertEquals(
            "https://wa.me/923001234567",
            ShellLogic.whatsAppUrl("0300 1234567"),
        )
        assertEquals(
            "https://wa.me/923001234567?text=Hello%20there",
            ShellLogic.whatsAppUrl("+92 300 1234567", "Hello there"),
        )
        assertNull(ShellLogic.whatsAppUrl(""))
        assertNull(ShellLogic.whatsAppUrl("123"))
        assertEquals("tel:+923001234567", ShellLogic.telUrl("0300-1234567"))
    }
}
