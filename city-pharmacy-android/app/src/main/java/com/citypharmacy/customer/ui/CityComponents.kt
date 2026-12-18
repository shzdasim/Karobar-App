package com.citypharmacy.customer.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.citypharmacy.customer.model.ShellLogic

/**
 * Shared Phase 1 design-system components: City green #064E3B / gold
 * #B45309, white background, grey-blue inactive, bold dark headings,
 * 12-16dp rounded corners, uppercase full-width primary buttons.
 */

/** Full-width green primary button with an UPPERCASE label. */
@Composable
fun PrimaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    busy: Boolean = false,
    containerColor: Color = CityGreen,
    contentColor: Color = Color.White,
) {
    Button(
        onClick = onClick,
        enabled = enabled && !busy,
        modifier = modifier.fillMaxWidth().height(52.dp),
        colors = ButtonDefaults.buttonColors(
            containerColor = containerColor,
            contentColor = contentColor,
        ),
        shape = RoundedCornerShape(14.dp),
    ) {
        if (busy) {
            CircularProgressIndicator(Modifier.size(22.dp), color = contentColor)
            Spacer(Modifier.width(10.dp))
        }
        Text(
            text.uppercase(),
            fontWeight = FontWeight.Bold,
            letterSpacing = 0.8.sp,
        )
    }
}

/** Full-width outlined secondary button, uppercase label. */
@Composable
fun SecondaryButton(
    text: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        modifier = modifier.fillMaxWidth().height(52.dp),
        shape = RoundedCornerShape(14.dp),
    ) {
        Text(
            text.uppercase(),
            fontWeight = FontWeight.Bold,
            letterSpacing = 0.8.sp,
            color = CityGreen,
        )
    }
}

/** Bold dark section heading with an optional trailing action. */
@Composable
fun SectionHeading(
    title: String,
    modifier: Modifier = Modifier,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Row(
        modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            title,
            color = CityGreen,
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.ExtraBold,
        )
        if (actionLabel != null && onAction != null) {
            Text(
                actionLabel,
                color = CityGold,
                style = MaterialTheme.typography.labelLarge,
                modifier = Modifier
                    .padding(start = 12.dp)
                    .clickable { onAction() }
                    .padding(vertical = 8.dp),
            )
        }
    }
}

/** Small pill badge (availability / percent-off / verified style). */
@Composable
fun CityPill(text: String, container: Color, content: Color) {
    Surface(
        color = container,
        shape = RoundedCornerShape(50),
    ) {
        Text(
            text,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
            fontSize = 12.sp,
            color = content,
            fontWeight = FontWeight.Bold,
        )
    }
}

/** Dots under the hero carousel / onboarding slides. */
@Composable
fun PageDots(count: Int, current: Int, modifier: Modifier = Modifier) {
    Row(
        modifier,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        repeat(count) { index ->
            val active = index == current
            Box(
                Modifier
                    .size(width = if (active) 22.dp else 8.dp, height = 8.dp)
                    .background(
                        if (active) CityGreen else CityInactive.copy(alpha = 0.35f),
                        RoundedCornerShape(50),
                    )
            )
        }
    }
}

fun openExternalUrl(context: Context, url: String) {
    runCatching {
        context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
    }
}

/** Opens WhatsApp to the published shop number; false if none published. */
@Composable
fun rememberWhatsAppOpener(): (String, String) -> Boolean {
    val context = LocalContext.current
    return { phone, message ->
        val url = ShellLogic.whatsAppUrl(phone, message)
        if (url == null) false else {
            openExternalUrl(context, url)
            true
        }
    }
}

@Composable
fun rememberCallOpener(): (String) -> Boolean {
    val context = LocalContext.current
    return { phone ->
        val url = ShellLogic.telUrl(phone)
        if (url == null) false else {
            openExternalUrl(context, url)
            true
        }
    }
}
