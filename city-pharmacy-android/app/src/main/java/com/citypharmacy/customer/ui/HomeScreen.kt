package com.citypharmacy.customer.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.BabyChangingStation
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Chat
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.Devices
import androidx.compose.material.icons.filled.Face
import androidx.compose.material.icons.filled.FitnessCenter
import androidx.compose.material.icons.filled.Healing
import androidx.compose.material.icons.filled.LocalOffer
import androidx.compose.material.icons.filled.LocalShipping
import androidx.compose.material.icons.filled.Medication
import androidx.compose.material.icons.filled.Payments
import androidx.compose.material.icons.filled.Place
import androidx.compose.material.icons.filled.ReceiptLong
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.ShoppingBasket
import androidx.compose.material.icons.filled.Spa
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import com.citypharmacy.customer.model.InfoPage
import com.citypharmacy.customer.model.MerchandisingParser
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.PromoBanner
import com.citypharmacy.customer.model.QuantitySelection
import com.citypharmacy.customer.model.ShellLogic
import com.citypharmacy.customer.model.formatRs
import kotlinx.coroutines.delay

/**
 * Phase 1 Home: rotating-placeholder search, address row, hero banner
 * carousel + dots, Categories 4-column tiles (real categories only),
 * promise/trust strip from the published shop profile, active-order
 * shortcut, Available medicines rail. Guests browse freely.
 */
@Composable
fun HomeScreen(state: UiState, viewModel: AppViewModel) {
    val profile = state.catalogue.profile
    var quantityFor by remember { mutableStateOf<Product?>(null) }

    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(bottom = 28.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        item {
            Column(Modifier.padding(horizontal = CityDimens.screenPadding)) {
                Spacer(Modifier.height(6.dp))
                SearchTeaser(state.query) { viewModel.go(Screen.PRODUCTS) }
                Spacer(Modifier.height(12.dp))
                AddressRow { viewModel.openInfo(InfoPage.DELIVERY) }
            }
        }
        item {
            HeroCarousel(state, viewModel)
        }
        item {
            PromiseStrip(state, viewModel)
        }
        val status = state.orderStatus
        if (state.lastOrderKey != null && status != null &&
            !status.isCancelledOrRejected &&
            status.status.lowercase() != "delivered"
        ) {
            item {
                Card(
                    colors = CardDefaults.cardColors(containerColor = CityGreen),
                    shape = RoundedCornerShape(16.dp),
                    modifier = Modifier.padding(horizontal = CityDimens.screenPadding)
                        .fillMaxWidth()
                        .clickable { viewModel.go(Screen.STATUS) },
                ) {
                    Row(
                        Modifier.padding(16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Filled.ReceiptLong, null, tint = Color.White)
                        Spacer(Modifier.width(12.dp))
                        Column(Modifier.weight(1f)) {
                            Text(
                                "Your order is in progress",
                                color = Color.White,
                                fontWeight = FontWeight.Bold,
                            )
                            Text(
                                status.friendlyStatus,
                                color = Color.White.copy(alpha = 0.88f),
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                        Icon(
                            Icons.AutoMirrored.Filled.ArrowForward,
                            contentDescription = "Track order",
                            tint = CityGoldSoft,
                        )
                    }
                }
            }
        }
        item {
            Column(Modifier.padding(horizontal = CityDimens.screenPadding)) {
                SectionHeading(
                    "Categories",
                    actionLabel = "All medicines",
                    onAction = { viewModel.openCategory("All") },
                )
                Spacer(Modifier.height(12.dp))
                when {
                    state.loading -> Row(verticalAlignment = Alignment.CenterVertically) {
                        CircularProgressIndicator(
                            color = CityGreen,
                            modifier = Modifier.size(22.dp),
                        )
                        Spacer(Modifier.width(10.dp))
                        Text("Loading categories…", color = CityInactive)
                    }
                    state.realCategories.isEmpty() -> Text(
                        "Categories will appear here once the pharmacy publishes its catalogue.",
                        color = CityInactive,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    else -> CategoryGrid(state.realCategories.take(12)) { category ->
                        viewModel.openCategory(category)
                    }
                }
            }
        }
        item {
            Column {
                Row(
                    Modifier.padding(horizontal = CityDimens.screenPadding),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.weight(1f)) {
                        SectionHeading(
                            "Available now",
                            actionLabel = "See all",
                            onAction = { viewModel.openCategory("All") },
                        )
                    }
                }
                Spacer(Modifier.height(12.dp))
                when {
                    state.loading -> Row(
                        Modifier.padding(horizontal = CityDimens.screenPadding),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(
                            color = CityGreen,
                            modifier = Modifier.size(22.dp),
                        )
                        Spacer(Modifier.width(10.dp))
                        Text("Loading medicines…", color = CityInactive)
                    }
                    state.error != null -> Column(
                        Modifier.padding(horizontal = CityDimens.screenPadding)
                    ) {
                        Text(
                            "Medicines could not load. Check your internet and try again.",
                            color = CityErrorText,
                        )
                        Spacer(Modifier.height(10.dp))
                        SecondaryButton("Try again", onClick = viewModel::loadCatalogue)
                    }
                    else -> {
                        val rail = state.catalogue.products
                            .filter { it.available }.take(10)
                        if (rail.isEmpty()) {
                            Text(
                                "No medicines are marked available right now. " +
                                    "Browse the full list or call the pharmacy.",
                                color = CityInactive,
                                modifier = Modifier.padding(
                                    horizontal = CityDimens.screenPadding
                                ),
                            )
                        } else {
                            LazyRow(
                                contentPadding = PaddingValues(
                                    horizontal = CityDimens.screenPadding
                                ),
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                items(rail, key = { it.id }) { product ->
                                    val inCart = QuantitySelection
                                        .existingLine(state.cart, product)
                                    Box(Modifier.width(268.dp)) {
                                        ProductCard(
                                            product,
                                            inCartQty = inCart?.qty ?: 0,
                                            inCartKind = inCart?.option?.kind,
                                        ) {
                                            if (product.sellOptions.isNotEmpty()) {
                                                quantityFor = product
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        if (profile.contactPhone.isNotBlank()) {
            item {
                PharmacistCard(state)
            }
        }
    }

    quantityFor?.let { product ->
        QuantityPopup(
            product = product,
            cart = state.cart,
            onDismiss = { quantityFor = null },
            onConfirm = { option, qty, editingKind ->
                viewModel.setCartQuantity(product, option, qty, editingKind)
                quantityFor = null
            },
        )
    }
}

@Composable
private fun SearchTeaser(query: String, onTap: () -> Unit) {
    var tick by remember { mutableIntStateOf(0) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(2600)
            tick++
        }
    }
    Surface(
        color = Color.White,
        shape = RoundedCornerShape(14.dp),
        border = BorderStroke(1.dp, CityBorder),
        shadowElevation = 2.dp,
        modifier = Modifier.fillMaxWidth().clickable { onTap() },
    ) {
        Row(
            Modifier.padding(horizontal = 16.dp, vertical = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Filled.Search, contentDescription = null, tint = CityGreen)
            Spacer(Modifier.width(12.dp))
            Text(
                if (query.isNotBlank()) query else ShellLogic.searchPlaceholder(tick),
                color = if (query.isNotBlank()) CityHeading else CityInactive,
                style = MaterialTheme.typography.bodyLarge,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun AddressRow(onTap: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable { onTap() }.padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Surface(color = CityGreenSoft, shape = RoundedCornerShape(50)) {
            Icon(
                Icons.Filled.Place,
                contentDescription = null,
                tint = CityGreen,
                modifier = Modifier.padding(9.dp).size(20.dp),
            )
        }
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(
                "No Address Selected",
                fontWeight = FontWeight.Bold,
                color = CityHeading,
            )
            Text(
                "Tap here to see delivery areas — address is added at checkout",
                color = CityInactive,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        Icon(Icons.Filled.ChevronRight, contentDescription = null, tint = CityGreen)
    }
}

@Composable
private fun HeroCarousel(state: UiState, viewModel: AppViewModel) {
    val profile = state.catalogue.profile
    val published = profile.merchandising.banners
    val banners = if (published.isNotEmpty()) published
    else MerchandisingParser.defaultBanners(profile)
    if (banners.isEmpty()) return
    val pagerState = rememberPagerState(pageCount = { banners.size })

    LaunchedEffect(banners.size) {
        if (banners.size > 1) {
            while (true) {
                delay(4500)
                val next = (pagerState.currentPage + 1) % banners.size
                runCatching { pagerState.animateScrollToPage(next) }
            }
        }
    }

    Column {
        HorizontalPager(
            state = pagerState,
            contentPadding = PaddingValues(horizontal = CityDimens.screenPadding),
            pageSpacing = 12.dp,
        ) { index ->
            val banner = banners[index]
            BannerCard(banner, tall = true) {
                when {
                    banner.category.isNotBlank() &&
                        state.realCategories.any {
                            it.equals(banner.category, ignoreCase = true)
                        } -> viewModel.openCategory(
                        state.realCategories.first {
                            it.equals(banner.category, ignoreCase = true)
                        }
                    )
                    published.isNotEmpty() -> viewModel.go(Screen.DEALS)
                    banner.title.contains("Prescription", ignoreCase = true) ->
                        viewModel.go(Screen.PRESCRIPTION)
                    else -> viewModel.openCategory("All")
                }
            }
        }
        if (banners.size > 1) {
            Spacer(Modifier.height(10.dp))
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                PageDots(count = banners.size, current = pagerState.currentPage)
            }
        }
    }
}

/** Full-width promo/promise banner (hero + Deals feed share this). */
@Composable
fun BannerCard(banner: PromoBanner, tall: Boolean = false, onTap: () -> Unit) {
    Card(
        colors = CardDefaults.cardColors(containerColor = CityGreen),
        shape = RoundedCornerShape(16.dp),
        elevation = CardDefaults.cardElevation(defaultElevation = 3.dp),
        modifier = Modifier.fillMaxWidth().clickable { onTap() },
    ) {
        Box {
            if (banner.imageUrl.isNotBlank()) {
                AsyncImage(
                    model = banner.imageUrl,
                    contentDescription = banner.title,
                    modifier = Modifier.matchParentSize()
                        .clip(RoundedCornerShape(16.dp)),
                    contentScale = ContentScale.Crop,
                )
                Box(
                    Modifier.matchParentSize()
                        .background(CityGreenDark.copy(alpha = 0.72f))
                )
            }
            // Gold accent disc, top-right (own treatment)
            Box(
                Modifier.align(Alignment.TopEnd).padding(14.dp).size(54.dp)
                    .background(CityGold.copy(alpha = 0.30f), RoundedCornerShape(50))
            )
            Column(
                Modifier.padding(20.dp)
                    .heightIn(min = if (tall) 148.dp else 128.dp),
                verticalArrangement = Arrangement.SpaceBetween,
            ) {
                Column {
                    if (banner.percentOff != null) {
                        CityPill(
                            "${banner.percentOff}% OFF",
                            container = CityGold,
                            content = Color.White,
                        )
                        Spacer(Modifier.height(10.dp))
                    }
                    Text(
                        banner.title,
                        color = Color.White,
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.ExtraBold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (banner.subtitle.isNotBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            banner.subtitle,
                            color = Color.White.copy(alpha = 0.90f),
                            style = MaterialTheme.typography.bodyMedium,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Surface(color = Color.White, shape = RoundedCornerShape(50)) {
                    Text(
                        (banner.cta.ifBlank { "Shop now" }).uppercase(),
                        color = CityGreenDark,
                        fontWeight = FontWeight.Bold,
                        fontSize = 12.sp,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun PromiseStrip(state: UiState, viewModel: AppViewModel) {
    val profile = state.catalogue.profile
    val chips = mutableListOf<Pair<ImageVector, String>>()
    when (profile.openNow) {
        true -> chips += Icons.Filled.CheckCircle to
            ("Open now" + if (profile.hoursLabel.isNotBlank()) " · ${profile.hoursLabel}" else "")
        false -> chips += Icons.Filled.Schedule to
            ("Closed now" + if (profile.hoursLabel.isNotBlank()) " · ${profile.hoursLabel}" else "")
        null -> if (profile.hoursLabel.isNotBlank()) {
            chips += Icons.Filled.Schedule to "Hours ${profile.hoursLabel}"
        }
    }
    if (!profile.orderingEnabled) {
        chips += Icons.Filled.Schedule to "Online ordering paused"
    }
    when {
        profile.deliveryFee != null && profile.freeDeliveryAbove != null ->
            chips += Icons.Filled.LocalShipping to
                "Delivery ${formatRs(profile.deliveryFee)} · free above " +
                formatRs(profile.freeDeliveryAbove)
        profile.deliveryFee != null ->
            chips += Icons.Filled.LocalShipping to
                "Delivery ${formatRs(profile.deliveryFee)}"
        profile.deliveryEnabled ->
            chips += Icons.Filled.LocalShipping to "Home delivery & pickup"
    }
    profile.minimumOrder?.takeIf { it > 0 }?.let {
        chips += Icons.Filled.ShoppingBasket to "Minimum order ${formatRs(it)}"
    }
    chips += Icons.Filled.Payments to "Cash on delivery"
    chips += Icons.Filled.VerifiedUser to "Pharmacist-checked"
    if (profile.contactPhone.isNotBlank()) {
        chips += Icons.Filled.Call to profile.contactPhone
    }

    Row(
        Modifier.horizontalScroll(rememberScrollState())
            .padding(horizontal = CityDimens.screenPadding),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        chips.forEach { (icon, label) ->
            Surface(
                color = CityMint,
                shape = RoundedCornerShape(50),
                border = BorderStroke(1.dp, CityBorder),
                modifier = Modifier.clickable {
                    if (label == profile.contactPhone) {
                        viewModel.openInfo(InfoPage.OUR_SHOP)
                    }
                },
            ) {
                Row(
                    Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(icon, null, tint = CityGreen, modifier = Modifier.size(17.dp))
                    Spacer(Modifier.width(7.dp))
                    Text(
                        label,
                        color = CityGreenDark,
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
        }
    }
}

@Composable
private fun CategoryGrid(categories: List<String>, onTap: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(14.dp)) {
        categories.chunked(4).forEach { row ->
            Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                row.forEach { category ->
                    Column(
                        Modifier.weight(1f).clickable { onTap(category) },
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Surface(
                            color = CityMint,
                            shape = RoundedCornerShape(16.dp),
                            border = BorderStroke(1.dp, CityBorder),
                            modifier = Modifier.fillMaxWidth().height(68.dp),
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    categoryIcon(category),
                                    contentDescription = null,
                                    tint = CityGreen,
                                    modifier = Modifier.size(30.dp),
                                )
                            }
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(
                            category,
                            style = MaterialTheme.typography.labelMedium,
                            color = CityHeading,
                            textAlign = TextAlign.Center,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                repeat(4 - row.size) { Spacer(Modifier.weight(1f)) }
            }
        }
    }
}

fun categoryIcon(category: String): ImageVector {
    val c = category.lowercase()
    return when {
        "baby" in c || "mother" in c || "child" in c -> Icons.Filled.BabyChangingStation
        "vitamin" in c || "nutrition" in c || "supplement" in c ||
            "protein" in c -> Icons.Filled.FitnessCenter
        "personal" in c || "beauty" in c || "skin" in c || "derma" in c ||
            "face" in c -> Icons.Filled.Face
        "device" in c || "nebul" in c || "monitor" in c -> Icons.Filled.Devices
        "hygiene" in c || "household" in c || "care" in c -> Icons.Filled.Spa
        "eye" in c || "ear" in c -> Icons.Filled.Visibility
        "pain" in c || "first aid" in c || "wound" in c -> Icons.Filled.Healing
        "food" in c || "beverage" in c || "snack" in c -> Icons.Filled.ShoppingBasket
        else -> Icons.Filled.Medication
    }
}

@Composable
private fun PharmacistCard(state: UiState) {
    val profile = state.catalogue.profile
    val openWhatsApp = rememberWhatsAppOpener()
    val openCall = rememberCallOpener()
    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(16.dp),
        border = BorderStroke(1.dp, CityBorder),
        modifier = Modifier.padding(horizontal = CityDimens.screenPadding).fillMaxWidth(),
    ) {
        Column(Modifier.padding(18.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Surface(color = CityGreenSoft, shape = RoundedCornerShape(50)) {
                    Icon(
                        Icons.Filled.Chat,
                        null,
                        tint = CityGreen,
                        modifier = Modifier.padding(11.dp).size(22.dp),
                    )
                }
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        "Talk to the pharmacy",
                        fontWeight = FontWeight.Bold,
                        color = CityHeading,
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Text(
                        profile.contactPhone +
                            if (profile.hoursLabel.isNotBlank()) {
                                " · ${profile.hoursLabel}"
                            } else {
                                ""
                            },
                        color = CityInactive,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
            Spacer(Modifier.height(14.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.weight(1f)) {
                    PrimaryButton("WhatsApp", onClick = {
                        openWhatsApp(
                            profile.contactPhone,
                            "Assalam-o-Alaikum, I have a question about a medicine.",
                        )
                    })
                }
                Box(Modifier.weight(1f)) {
                    SecondaryButton("Call", onClick = { openCall(profile.contactPhone) })
                }
            }
        }
    }
}

/**
 * Deals tab: full-width banner feed from published merchandising.
 * Offers are deferred (Phase 3), so with no published banners this is
 * an honest empty state — never an invented discount.
 */
@Composable
fun DealsScreen(state: UiState, viewModel: AppViewModel) {
    val banners = state.catalogue.profile.merchandising.banners
    if (banners.isEmpty()) {
        Centered {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Surface(color = CityGoldSoft, shape = RoundedCornerShape(50)) {
                    Icon(
                        Icons.Filled.LocalOffer,
                        contentDescription = null,
                        tint = CityGold,
                        modifier = Modifier.padding(18.dp).size(34.dp),
                    )
                }
                Spacer(Modifier.height(16.dp))
                Text(
                    "No deals right now",
                    style = MaterialTheme.typography.titleLarge,
                    color = CityHeading,
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    "When City Pharmacy publishes an offer, it will appear here. " +
                        "Medicines are available at their regular prices meanwhile.",
                    color = CityInactive,
                    textAlign = TextAlign.Center,
                    style = MaterialTheme.typography.bodyMedium,
                )
                Spacer(Modifier.height(18.dp))
                PrimaryButton(
                    "Browse medicines",
                    onClick = { viewModel.openCategory("All") },
                )
            }
        }
        return
    }
    LazyColumn(
        Modifier.fillMaxSize(),
        contentPadding = PaddingValues(CityDimens.screenPadding),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        items(banners) { banner ->
            BannerCard(banner) {
                val match = state.realCategories.firstOrNull {
                    it.equals(banner.category, ignoreCase = true)
                }
                viewModel.openCategory(match ?: "All")
            }
        }
    }
}
