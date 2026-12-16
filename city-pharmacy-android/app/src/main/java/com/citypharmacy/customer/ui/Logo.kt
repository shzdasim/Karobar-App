package com.citypharmacy.customer.ui

import androidx.compose.foundation.Image
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import com.citypharmacy.customer.R

/**
 * Approved flat green/gold City Pharmacy wordmark
 * (CITY #064E3B / PHARMACY #B45309, transparent background).
 * Used in the app header, auth screens and the not-configured screen;
 * the same artwork is the launcher/adaptive icon and splash logo.
 * It must sit on white/cream — the green "CITY" half disappears on
 * the deep-green header colour, so never place it directly on green.
 */
@Composable
fun CityPharmacyLogo(
    modifier: Modifier = Modifier,
    contentDescription: String? = "City Pharmacy",
) {
    Image(
        painter = painterResource(R.drawable.city_pharmacy_logo),
        contentDescription = contentDescription,
        modifier = modifier,
        contentScale = ContentScale.Fit,
    )
}
