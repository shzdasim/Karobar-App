package com.citypharmacy.customer.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.LocalShipping
import androidx.compose.material.icons.filled.Medication
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material.icons.filled.ReceiptLong
import androidx.compose.material.icons.filled.Storefront
import androidx.compose.material.icons.filled.UploadFile
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import com.citypharmacy.customer.model.ShellLogic
import kotlinx.coroutines.launch

/**
 * First-launch onboarding: 3 slides, Prev/Next + dots, skippable, shown
 * once (persisted in AppViewModel). Own icon illustration treatment —
 * oversized phone card + icons on a green ellipse, City green/gold.
 * No DVAGO artwork or copy.
 */
private data class OnboardingSlide(
    val title: String,
    val subtitle: String,
    val mainIcon: ImageVector,
    val badgeIcon: ImageVector,
)

private val SLIDES = listOf(
    OnboardingSlide(
        title = "Upload Your Prescription",
        subtitle = "Only controlled (narcotic) medicines need a prescription. " +
            "Upload a clear photo at checkout and the pharmacist verifies it.",
        mainIcon = Icons.Filled.UploadFile,
        badgeIcon = Icons.Filled.ReceiptLong,
    ),
    OnboardingSlide(
        title = "Genuine Medicine, Pharmacist-Checked",
        subtitle = "Every order from City Pharmacy is checked by the pharmacy " +
            "before it is packed for you.",
        mainIcon = Icons.Filled.Medication,
        badgeIcon = Icons.Filled.VerifiedUser,
    ),
    OnboardingSlide(
        title = "Fast Local Delivery & Pickup",
        subtitle = "Order from home and pay cash on delivery, or pick up " +
            "from the shop counter — whichever is easier.",
        mainIcon = Icons.Filled.LocalShipping,
        badgeIcon = Icons.Filled.Storefront,
    ),
)

@Composable
fun OnboardingScreen(onDone: () -> Unit) {
    val pagerState = rememberPagerState(pageCount = { ShellLogic.ONBOARDING_SLIDES })
    val scope = rememberCoroutineScope()
    val page = pagerState.currentPage

    Column(
        // Edge-to-edge is on (MainActivity): keep logo/SKIP below the
        // status bar and PREV/NEXT above the navigation bar.
        Modifier.fillMaxSize().background(Color.White)
            .statusBarsPadding().navigationBarsPadding()
            .padding(horizontal = 24.dp, vertical = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically) {
            CityPharmacyLogo(Modifier.width(150.dp))
            TextButton(onClick = onDone) {
                Text("SKIP", color = CityInactive, fontWeight = FontWeight.Bold)
            }
        }
        HorizontalPager(
            state = pagerState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
        ) { index ->
            val slide = SLIDES[index]
            BoxWithConstraints(Modifier.fillMaxSize()) {
                val compact = maxHeight < 540.dp
                Column(
                    Modifier.fillMaxSize().padding(horizontal = 8.dp, vertical = 8.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    SlideIllustration(slide, compact)
                    Spacer(Modifier.height(if (compact) 14.dp else 36.dp))
                    Text(
                        slide.title,
                        style = if (compact) {
                            MaterialTheme.typography.titleLarge
                        } else {
                            MaterialTheme.typography.headlineSmall
                        },
                        color = CityHeading,
                        textAlign = TextAlign.Center,
                    )
                    Spacer(Modifier.height(8.dp))
                    Text(
                        slide.subtitle,
                        style = if (compact) {
                            MaterialTheme.typography.bodyMedium
                        } else {
                            MaterialTheme.typography.bodyLarge
                        },
                        color = CityInactive,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.widthIn(max = 420.dp),
                    )
                }
            }
        }
        Spacer(Modifier.height(12.dp))
        PageDots(count = ShellLogic.ONBOARDING_SLIDES, current = page)
        Spacer(Modifier.height(24.dp))
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TextButton(
                onClick = {
                    scope.launch {
                        pagerState.animateScrollToPage(ShellLogic.onboardingPrev(page))
                    }
                },
                enabled = page > 0,
            ) {
                Text(
                    "PREV",
                    color = if (page > 0) CityInactive else CityInactive.copy(alpha = 0.35f),
                    fontWeight = FontWeight.Bold,
                )
            }
            if (ShellLogic.isLastOnboardingSlide(page)) {
                PrimaryButton(
                    text = "Get started",
                    onClick = onDone,
                    modifier = Modifier.width(190.dp),
                )
            } else {
                PrimaryButton(
                    text = "Next",
                    onClick = {
                        scope.launch {
                            pagerState.animateScrollToPage(ShellLogic.onboardingNext(page))
                        }
                    },
                    modifier = Modifier.width(150.dp),
                )
            }
        }
    }
}

/** Own illustration: phone card + big icon on a green/gold ellipse. */
@Composable
private fun SlideIllustration(slide: OnboardingSlide, compact: Boolean = false) {
    Box(
        Modifier.size(
            width = if (compact) 210.dp else 300.dp,
            height = if (compact) 182.dp else 260.dp,
        ),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.fillMaxSize()) {
            drawOval(
                color = CityGreenSoft,
                topLeft = Offset(size.width * 0.04f, size.height * 0.52f),
                size = Size(size.width * 0.92f, size.height * 0.42f),
            )
            drawOval(
                color = CityGoldSoft,
                topLeft = Offset(size.width * 0.62f, size.height * 0.06f),
                size = Size(size.width * 0.30f, size.height * 0.30f),
            )
            drawCircle(
                color = CityGold.copy(alpha = 0.55f),
                radius = size.minDimension * 0.035f,
                center = Offset(size.width * 0.14f, size.height * 0.22f),
            )
            drawCircle(
                color = CityGreen.copy(alpha = 0.35f),
                radius = size.minDimension * 0.025f,
                center = Offset(size.width * 0.88f, size.height * 0.62f),
            )
        }
        // Oversized phone
        Surface(
            color = Color.White,
            shape = RoundedCornerShape(28.dp),
            shadowElevation = 8.dp,
            border = androidx.compose.foundation.BorderStroke(2.dp, CityBorder),
            modifier = Modifier.size(
                        width = if (compact) 105.dp else 150.dp,
                        height = if (compact) 154.dp else 220.dp,
                    ),
        ) {
            Column(
                Modifier.fillMaxSize().padding(16.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Surface(color = CityGreen, shape = RoundedCornerShape(20.dp)) {
                    Icon(
                        slide.mainIcon,
                        contentDescription = null,
                        tint = Color.White,
                        modifier = Modifier.padding(18.dp).size(52.dp),
                    )
                }
                Spacer(Modifier.height(16.dp))
                Box(
                    Modifier.width(84.dp).height(10.dp)
                        .background(CityGreenSoft, RoundedCornerShape(50))
                )
                Spacer(Modifier.height(8.dp))
                Box(
                    Modifier.width(60.dp).height(10.dp)
                        .background(CityGoldSoft, RoundedCornerShape(50))
                )
                Spacer(Modifier.height(16.dp))
                Icon(
                    Icons.Filled.PhoneAndroid,
                    contentDescription = null,
                    tint = CityInactive,
                    modifier = Modifier.size(20.dp),
                )
            }
        }
        // Floating badge
        Surface(
            color = CityGold,
            shape = RoundedCornerShape(50),
            shadowElevation = 6.dp,
            modifier = Modifier.align(Alignment.TopEnd).offset(x = (-18).dp, y = 26.dp),
        ) {
            Icon(
                slide.badgeIcon,
                contentDescription = null,
                tint = Color.White,
                modifier = Modifier.padding(12.dp).size(28.dp),
            )
        }
        Surface(
            color = CityGreenSoft,
            shape = RoundedCornerShape(50),
            modifier = Modifier.align(Alignment.BottomStart).offset(x = 16.dp, y = (-30).dp),
        ) {
            Icon(
                Icons.Filled.Medication,
                contentDescription = null,
                tint = CityGreen,
                modifier = Modifier.padding(10.dp).size(22.dp),
            )
        }
    }
}
