package com.citypharmacy.customer.ui

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

/**
 * Pull-to-refresh shell (Malik, 2026-12-19): Material3
 * [PullToRefreshBox] (already in the project's Compose BOM — no new
 * dependency) wrapped once around every main screen in App.kt, so
 * pulling down anywhere reloads that screen's live data like a
 * normal app. The child screen is never recreated by a refresh, so
 * scroll position, typed form fields and the search query survive.
 *
 * The gesture needs a scrollable child (LazyColumn / verticalScroll)
 * — every main screen has one, and empty states use
 * the scrollable Centered container so even "No orders yet"
 * can be pulled.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CityPullToRefresh(
    isRefreshing: Boolean,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable () -> Unit,
) {
    PullToRefreshBox(
        isRefreshing = isRefreshing,
        onRefresh = onRefresh,
        modifier = modifier.fillMaxSize(),
    ) {
        content()
    }
}

/**
 * Honest refresh-failure banner, shown over the top of the current
 * screen by the shell: the old data stays visible underneath and
 * the customer can dismiss or simply pull down again.
 */
@Composable
fun RefreshErrorBanner(message: String, onDismiss: () -> Unit) {
    Surface(
        color = CityGoldSoft,
        shape = RoundedCornerShape(14.dp),
        shadowElevation = 4.dp,
        modifier = Modifier.fillMaxWidth()
            .padding(horizontal = CityDimens.screenPadding, vertical = 8.dp),
    ) {
        Row(
            Modifier.padding(start = 14.dp, top = 6.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(
                Icons.Filled.Warning,
                contentDescription = null,
                tint = CityGold,
                modifier = Modifier.size(20.dp),
            )
            Spacer(Modifier.width(10.dp))
            Text(
                message,
                color = CityHeading,
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = onDismiss) {
                Icon(
                    Icons.Filled.Close,
                    contentDescription = "Dismiss",
                    tint = CityGold,
                )
            }
        }
    }
}
