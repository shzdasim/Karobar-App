package com.citypharmacy.customer.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

// Locked City Pharmacy colours (logo): deep green + gold.
val CityGreen = Color(0xFF064E3B)
val CityGreenDark = Color(0xFF04382A)
val CityGreenSoft = Color(0xFFE3EFE9)
val CityGold = Color(0xFFB45309)
val CityGoldSoft = Color(0xFFFBF0DC)
val CityBackground = Color(0xFFFAF8F3)

private val CityColors = lightColorScheme(
    primary = CityGreen,
    onPrimary = Color.White,
    primaryContainer = CityGreenSoft,
    onPrimaryContainer = CityGreenDark,
    secondary = CityGold,
    onSecondary = Color.White,
    secondaryContainer = CityGoldSoft,
    onSecondaryContainer = Color(0xFF5C3204),
    background = CityBackground,
    surface = Color.White,
    onBackground = Color(0xFF1C2420),
    onSurface = Color(0xFF1C2420),
)

@Composable
fun CityPharmacyTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = CityColors, content = content)
}
