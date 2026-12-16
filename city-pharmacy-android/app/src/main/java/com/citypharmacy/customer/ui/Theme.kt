package com.citypharmacy.customer.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.shape.RoundedCornerShape

// Locked City Pharmacy colours (logo): deep green + gold.
val CityGreen = Color(0xFF064E3B)
val CityGreenDark = Color(0xFF04382A)
val CityGreenSoft = Color(0xFFDDEEE5)
val CityMint = Color(0xFFEFF8F2)
val CityTrustBlue = Color(0xFF0369A1)
val CityGold = Color(0xFFB45309)
val CityGoldSoft = Color(0xFFFBF0DC)
val CityBackground = Color(0xFFF0F7F2)
/** Muted text: >=4.5:1 on cream/white (plain Color.Gray failed on cream). */
val CityMuted = Color(0xFF55645B)
val CityErrorSoft = Color(0xFFF6E3E3)
val CityErrorText = Color(0xFF8C2626)

/**
 * Single spacing/size scale for every screen (UI/UX audit 2026-12-16).
 * 4dp grid; primary buttons are 48dp (Material touch target) — the old
 * 52-54dp full-width buttons looked oversized (Malik). Content is
 * capped at 840dp so tablets/landscape do not stretch forms edge to
 * edge; phones (<600dp) are unaffected.
 */
object CityDimens {
    val screenPadding = 16.dp
    val cardPadding = 16.dp
    val gapXs = 4.dp
    val gapSm = 8.dp
    val gapMd = 12.dp
    val gapLg = 16.dp
    val gapXl = 24.dp
    val buttonHeight = 48.dp
    val compactButtonHeight = 48.dp
    val touchTarget = 48.dp
    val maxContentWidth = 840.dp
    val formMaxWidth = 560.dp
    val logoMaxWidth = 260.dp
    val productImage = 72.dp
    val cardRadius = 20.dp
    val sheetRadius = 28.dp
    val fieldRadius = 16.dp
}

private val CityColors = lightColorScheme(
    primary = CityGreen,
    onPrimary = Color.White,
    primaryContainer = CityGreenSoft,
    onPrimaryContainer = CityGreenDark,
    secondary = CityGold,
    onSecondary = Color.White,
    secondaryContainer = CityGoldSoft,
    tertiary = CityTrustBlue,
    tertiaryContainer = Color(0xFFE0F2FE),
    onTertiaryContainer = Color(0xFF075985),
    surfaceVariant = CityMint,
    surfaceContainer = Color.White,
    surfaceContainerLow = Color(0xFFF7FBF8),
    surfaceContainerHigh = CityGreenSoft,
    onSecondaryContainer = Color(0xFF5C3204),
    background = CityBackground,
    surface = Color.White,
    onBackground = Color(0xFF1C2420),
    onSurface = Color(0xFF1C2420),
    onSurfaceVariant = CityMuted,
    outline = Color(0xFF9DB5A7),
    outlineVariant = Color(0xFFD4E3D9),
    error = CityErrorText,
)

/** Type scale: nothing below 12sp; body 15-16sp, titles 20sp. */
private val CityTypography = Typography(
    headlineMedium = TextStyle(fontSize = 28.sp, lineHeight = 34.sp, fontWeight = FontWeight.ExtraBold),
    headlineSmall = TextStyle(fontSize = 24.sp, lineHeight = 30.sp, fontWeight = FontWeight.ExtraBold),
    titleLarge = TextStyle(fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.ExtraBold),
    titleMedium = TextStyle(fontSize = 16.sp, lineHeight = 22.sp, fontWeight = FontWeight.Bold),
    titleSmall = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Bold),
    bodyLarge = TextStyle(fontSize = 16.sp, lineHeight = 24.sp),
    bodyMedium = TextStyle(fontSize = 15.sp, lineHeight = 22.sp),
    bodySmall = TextStyle(fontSize = 13.sp, lineHeight = 19.sp),
    labelLarge = TextStyle(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.Bold),
    labelMedium = TextStyle(fontSize = 13.sp, lineHeight = 18.sp, fontWeight = FontWeight.Bold),
    labelSmall = TextStyle(fontSize = 12.sp, lineHeight = 16.sp, fontWeight = FontWeight.Bold),
)

private val CityShapes = Shapes(
    extraSmall = RoundedCornerShape(10.dp),
    small = RoundedCornerShape(14.dp),
    medium = RoundedCornerShape(18.dp),
    large = RoundedCornerShape(24.dp),
    extraLarge = RoundedCornerShape(28.dp),
)

@Composable
fun CityPharmacyTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = CityColors,
        typography = CityTypography,
        shapes = CityShapes,
        content = content,
    )
}

/**
 * Centres content and caps its width on large screens / landscape /
 * tablets, so forms and lists keep a readable measure instead of
 * stretching full width. Font scaling is left to the system (sp).
 */
@Composable
fun ResponsiveContent(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
        Box(Modifier.widthIn(max = CityDimens.maxContentWidth).fillMaxSize()) {
            content()
        }
    }
}
