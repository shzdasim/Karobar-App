package com.citypharmacy.customer

import androidx.compose.ui.unit.dp
import com.citypharmacy.customer.ui.CityDimens
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** UI/UX audit tokens: buttons not oversized, touch targets kept. */
class UiTokensTest {
    @Test fun primaryButtonIs48dpNotOversized() {
        assertEquals(48.dp, CityDimens.buttonHeight)
        assertTrue(CityDimens.touchTarget >= 48.dp)
    }
    @Test fun contentCappedForLargeScreens() {
        assertEquals(840.dp, CityDimens.maxContentWidth)
        assertEquals(560.dp, CityDimens.formMaxWidth)
        assertTrue(CityDimens.logoMaxWidth < CityDimens.maxContentWidth)
    }
    @Test fun redesignRadiiAreVisibleAndConsistent() {
        // Phase 1 design system: 12-16dp rounded cards/fields.
        assertEquals(16.dp, CityDimens.cardRadius)
        assertEquals(20.dp, CityDimens.sheetRadius)
        assertEquals(12.dp, CityDimens.fieldRadius)
        assertEquals(72.dp, CityDimens.productImage)
    }
    @Test fun spacingOn4dpGrid() {
        listOf(CityDimens.gapXs, CityDimens.gapSm, CityDimens.gapMd,
            CityDimens.gapLg, CityDimens.gapXl, CityDimens.screenPadding)
            .forEach { assertEquals(0f, it.value % 4f, 0.01f) }
    }
}
