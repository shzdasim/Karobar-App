package com.citypharmacy.customer.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Article
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Chat
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.FavoriteBorder
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.LocalOffer
import androidx.compose.material.icons.filled.LocalShipping
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.NotificationsActive
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Place
import androidx.compose.material.icons.filled.PrivacyTip
import androidx.compose.material.icons.filled.QuestionAnswer
import androidx.compose.material.icons.filled.ReceiptLong
import androidx.compose.material.icons.filled.Replay
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.ShoppingCart
import androidx.compose.material.icons.filled.Storefront
import androidx.compose.material.icons.filled.UploadFile
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.citypharmacy.customer.model.BottomTab
import com.citypharmacy.customer.model.InfoPage
import com.citypharmacy.customer.model.ShellLogic
import com.citypharmacy.customer.model.formatRs

/**
 * Phase 1 app shell: white header (hamburger + City logo, Deliver to /
 * Select Address, favourites heart), bottom nav HOME / DEALS / raised
 * center cart with badge / PRESCRIPTION / USER with active indicator,
 * and the drawer (green rounded header; Deals, Feedback, Our Shop,
 * FAQs, Privacy, Return, Delivery, Terms — every row a real page).
 */

@Composable
fun CityHeader(
    state: UiState,
    onMenu: () -> Unit,
    onDeliverTo: () -> Unit,
    onFavourites: () -> Unit,
) {
    Surface(color = Color.White, shadowElevation = 2.dp) {
        BoxWithConstraints(
            Modifier.fillMaxWidth().statusBarsPadding()
                .padding(horizontal = 6.dp, vertical = 6.dp),
        ) {
            // Narrow phones: two rows so logo, address and heart all
            // stay fully visible instead of clipping off the edge.
            if (maxWidth < 320.dp) {
                Column(Modifier.fillMaxWidth()) {
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        IconButton(onClick = onMenu, modifier = Modifier.size(40.dp)) {
                            Icon(Icons.Filled.Menu, contentDescription = "Menu", tint = CityGreen)
                        }
                        CityPharmacyLogo(
                            Modifier.weight(1f).height(24.dp),
                            contentDescription = state.catalogue.profile.name,
                        )
                        IconButton(onClick = onFavourites, modifier = Modifier.size(40.dp)) {
                            Icon(
                                Icons.Filled.Favorite,
                                contentDescription = "Favourites",
                                tint = CityHeart,
                            )
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth().clickable { onDeliverTo() }
                            .padding(end = 8.dp, bottom = 2.dp),
                        horizontalArrangement = Arrangement.End,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            "Deliver to  ",
                            color = CityInactive,
                            fontSize = 11.sp,
                            maxLines = 1,
                            softWrap = false,
                        )
                        Text(
                            state.defaultAddress?.let {
                                it.label + if (it.area.isNotBlank()) ", ${it.area}" else ""
                            } ?: "Select Address",
                            color = CityGreen,
                            fontWeight = FontWeight.ExtraBold,
                            fontSize = 13.sp,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
            } else {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(onClick = onMenu) {
                        Icon(Icons.Filled.Menu, contentDescription = "Menu", tint = CityGreen)
                    }
                    CityPharmacyLogo(
                        Modifier.weight(1f, fill = false).height(28.dp),
                        contentDescription = state.catalogue.profile.name,
                    )
                    Spacer(Modifier.weight(1f))
                    Column(
                        Modifier.clickable { onDeliverTo() }
                            .padding(horizontal = 8.dp, vertical = 4.dp),
                        horizontalAlignment = Alignment.End,
                    ) {
                        Text(
                            "Deliver to",
                            color = CityInactive,
                            fontSize = 11.sp,
                            lineHeight = 13.sp,
                            maxLines = 1,
                            softWrap = false,
                        )
                        Text(
                            state.defaultAddress?.let {
                                it.label + if (it.area.isNotBlank()) ", ${it.area}" else ""
                            } ?: "Select Address",
                            color = CityGreen,
                            fontWeight = FontWeight.ExtraBold,
                            fontSize = 14.sp,
                            lineHeight = 16.sp,
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                    IconButton(onClick = onFavourites) {
                        Icon(
                            Icons.Filled.Favorite,
                            contentDescription = "Favourites",
                            tint = CityHeart,
                        )
                    }
                }
            }
        }
    }
}

/** Back + title header for sub-screens (medicines, cart, info…). */
@Composable
fun CitySubHeader(title: String, onBack: () -> Unit) {
    Surface(color = Color.White, shadowElevation = 2.dp) {
        Row(
            Modifier.fillMaxWidth().statusBarsPadding()
                .padding(horizontal = 6.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack) {
                Icon(
                    Icons.AutoMirrored.Filled.ArrowBack,
                    contentDescription = "Back",
                    tint = CityGreen,
                )
            }
            Text(
                title,
                color = CityHeading,
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.ExtraBold,
            )
        }
    }
}

@Composable
fun CityBottomNav(state: UiState, viewModel: AppViewModel) {
    val active = ShellLogic.tabForScreen(state.screen.name)
    Surface(color = Color.White, shadowElevation = 10.dp) {
        Column(Modifier.navigationBarsPadding()) {
            HorizontalDivider(color = CityBorder)
            Row(
                Modifier.fillMaxWidth().height(78.dp)
                    .padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                NavTab(
                    label = "HOME",
                    icon = Icons.Filled.Home,
                    selected = active == BottomTab.HOME,
                    modifier = Modifier.weight(1f),
                ) { viewModel.go(Screen.HOME) }
                NavTab(
                    label = "DEALS",
                    icon = Icons.Filled.LocalOffer,
                    selected = active == BottomTab.DEALS,
                    modifier = Modifier.weight(1f),
                ) { viewModel.go(Screen.DEALS) }
                // Raised center cart — the signature slot.
                Box(
                    Modifier.weight(1f).fillMaxHeight(),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally) {
                        Surface(
                            color = if (active == BottomTab.CART) CityGold else CityGreen,
                            shape = RoundedCornerShape(16.dp),
                            shadowElevation = 6.dp,
                            modifier = Modifier.offset(y = (-12).dp)
                                .size(52.dp)
                                .clickable { viewModel.go(Screen.CART) },
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                BadgedBox(badge = {
                                    if (state.cartCount > 0) {
                                        Badge(
                                            containerColor = CityGold,
                                            contentColor = Color.White,
                                        ) { Text("${state.cartCount}") }
                                    }
                                }) {
                                    Icon(
                                        Icons.Filled.ShoppingCart,
                                        contentDescription = "Cart",
                                        tint = Color.White,
                                        modifier = Modifier.size(26.dp),
                                    )
                                }
                            }
                        }
                        Spacer(Modifier.height(2.dp))
                        Text(
                            "CART",
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Bold,
                            color = if (active == BottomTab.CART) {
                                CityGreen
                            } else {
                                CityInactive
                            },
                            maxLines = 1,
                            softWrap = false,
                        )
                    }
                }
                NavTab(
                    label = "PRESCRIPTION",
                    icon = Icons.Filled.Description,
                    selected = active == BottomTab.PRESCRIPTION,
                    modifier = Modifier.weight(1f),
                ) { viewModel.go(Screen.PRESCRIPTION) }
                NavTab(
                    label = "USER",
                    icon = Icons.Filled.Person,
                    selected = active == BottomTab.USER,
                    modifier = Modifier.weight(1f),
                ) { viewModel.go(Screen.ACCOUNT) }
            }
        }
    }
}

@Composable
private fun NavTab(
    label: String,
    icon: ImageVector,
    selected: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val color = if (selected) CityGreen else CityInactive
    Column(
        modifier.fillMaxHeight().clickable { onClick() },
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        // Active indicator bar above the tab.
        Box(
            Modifier.width(28.dp).height(3.dp)
                .background(
                    if (selected) CityGreen else Color.Transparent,
                    RoundedCornerShape(50),
                )
        )
        Spacer(Modifier.height(5.dp))
        Icon(icon, contentDescription = label, tint = color, modifier = Modifier.size(24.dp))
        Spacer(Modifier.height(2.dp))
        Text(label, fontSize = 10.sp, fontWeight = FontWeight.Bold, color = color, maxLines = 1, softWrap = false)
    }
}

private data class DrawerItem(
    val label: String,
    val icon: ImageVector,
    val action: () -> Unit,
)

@Composable
fun CityDrawerContent(
    state: UiState,
    viewModel: AppViewModel,
    onNavigate: () -> Unit,
) {
    val profile = state.catalogue.profile
    val items = listOf(
        DrawerItem("Deals", Icons.Filled.LocalOffer) { viewModel.go(Screen.DEALS) },
        DrawerItem("My Orders", Icons.Filled.ReceiptLong) { viewModel.go(Screen.ORDERS) },
        DrawerItem("Saved Addresses", Icons.Filled.Place) { viewModel.go(Screen.ADDRESSES) },
        DrawerItem("Feedback", Icons.Filled.Chat) { viewModel.openInfo(InfoPage.FEEDBACK) },
        DrawerItem("Our Shop", Icons.Filled.Storefront) { viewModel.openInfo(InfoPage.OUR_SHOP) },
        DrawerItem("FAQs", Icons.Filled.QuestionAnswer) { viewModel.openInfo(InfoPage.FAQS) },
        DrawerItem("Privacy Policy", Icons.Filled.PrivacyTip) { viewModel.openInfo(InfoPage.PRIVACY) },
        DrawerItem("Return Policy", Icons.Filled.Replay) { viewModel.openInfo(InfoPage.RETURN) },
        DrawerItem("Delivery Policy", Icons.Filled.LocalShipping) { viewModel.openInfo(InfoPage.DELIVERY) },
        DrawerItem("Terms & Service", Icons.AutoMirrored.Filled.Article) { viewModel.openInfo(InfoPage.TERMS) },
    )
    Column(Modifier.fillMaxHeight().background(Color.White)) {
        // Green header block with large rounded bottom-right corner.
        Surface(
            color = CityGreen,
            shape = RoundedCornerShape(bottomEnd = 44.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(start = 22.dp, end = 22.dp, top = 34.dp, bottom = 26.dp)) {
                Surface(color = Color.White, shape = RoundedCornerShape(14.dp)) {
                    CityPharmacyLogo(
                        Modifier.height(40.dp).padding(horizontal = 12.dp, vertical = 6.dp),
                        contentDescription = profile.name,
                    )
                }
                Spacer(Modifier.height(14.dp))
                Text(
                    when {
                        state.isRegistered ->
                            state.account?.name?.ifBlank { "Welcome" } ?: "Welcome"
                        else -> "Welcome, guest"
                    },
                    color = Color.White,
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.ExtraBold,
                )
                Text(
                    when {
                        state.isRegistered -> state.account?.phoneE164 ?: ""
                        else -> "Browse freely — login only to order"
                    },
                    color = Color.White.copy(alpha = 0.88f),
                    style = MaterialTheme.typography.bodySmall,
                )
                if (profile.openNow != null || profile.hoursLabel.isNotBlank()) {
                    Spacer(Modifier.height(8.dp))
                    Text(
                        listOfNotNull(
                            when (profile.openNow) {
                                true -> "Open now"
                                false -> "Closed now"
                                null -> null
                            },
                            profile.hoursLabel.takeIf { it.isNotBlank() },
                        ).joinToString(" · "),
                        color = CityGoldSoft,
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
        }
        Column(
            Modifier.verticalScroll(rememberScrollState())
                .padding(vertical = 10.dp),
        ) {
            items.forEach { item ->
                Row(
                    Modifier.fillMaxWidth()
                        .clickable {
                            item.action()
                            onNavigate()
                        }
                        .padding(horizontal = 22.dp, vertical = 15.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(item.icon, null, tint = CityGreen, modifier = Modifier.size(22.dp))
                    Spacer(Modifier.width(16.dp))
                    Text(
                        item.label,
                        color = CityHeading,
                        style = MaterialTheme.typography.bodyLarge,
                        modifier = Modifier.weight(1f),
                    )
                    Icon(
                        Icons.Filled.ChevronRight,
                        contentDescription = null,
                        tint = CityInactive,
                    )
                }
            }
        }
    }
}

// ------------------------------------------------------------ info pages

@Composable
fun InfoScreen(state: UiState, viewModel: AppViewModel) {
    when (state.infoPage) {
        InfoPage.FEEDBACK -> FeedbackScreen(state, viewModel)
        InfoPage.OUR_SHOP -> OurShopScreen(state, viewModel)
        InfoPage.FAQS -> FaqScreen(state)
        InfoPage.PRIVACY -> PolicyScreen(privacySections(state))
        InfoPage.RETURN -> PolicyScreen(returnSections(state))
        InfoPage.DELIVERY -> PolicyScreen(deliverySections(state))
        InfoPage.TERMS -> PolicyScreen(termsSections(state))
    }
}

@Composable
private fun PolicyScreen(sections: List<Pair<String, String>>) {
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(CityDimens.screenPadding),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        sections.forEach { (heading, body) ->
            Column {
                Text(
                    heading,
                    color = CityHeading,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.ExtraBold,
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    body,
                    color = CityInactive,
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
        }
        Spacer(Modifier.height(24.dp))
    }
}

private fun feeSentence(state: UiState): String {
    val p = state.catalogue.profile
    val parts = mutableListOf<String>()
    p.deliveryFee?.takeIf { it >= 0 }?.let {
        parts += if (it <= 0) "delivery is FREE" else "delivery fee is ${formatRs(it)}"
    }
    p.freeDeliveryAbove?.takeIf { it > 0 }?.let {
        parts += "free on orders above ${formatRs(it)}"
    }
    p.minimumOrder?.takeIf { it > 0 }?.let { parts += "minimum order ${formatRs(it)}" }
    return if (parts.isEmpty()) {
        "Any delivery fee is confirmed by the pharmacy before your order is packed."
    } else {
        parts.joinToString(", ").replaceFirstChar { it.uppercase() } + "."
    }
}

private fun deliverySections(state: UiState): List<Pair<String, String>> {
    val p = state.catalogue.profile
    val sections = mutableListOf<Pair<String, String>>()
    sections += "How delivery works" to
        "Place your order in the app, the pharmacy confirms it on your " +
        "mobile number, packs your medicines, and delivers to the address " +
        "you enter at checkout. Pay cash on delivery — no card needed."
    if (p.deliveryAreasNote.isNotBlank()) {
        sections += "Delivery areas" to p.deliveryAreasNote
    }
    sections += "Fees" to feeSentence(state)
    sections += "Pickup" to
        "You can also choose pickup at checkout and pay at the shop counter" +
        if (p.address.isNotBlank()) " (${p.address})." else "."
    if (p.hoursLabel.isNotBlank()) {
        sections += "Shop hours" to
            "Orders are handled during shop hours (${p.hoursLabel}). " +
            "An order placed while the shop is closed is confirmed when it opens."
    }
    if (!p.orderingEnabled) {
        sections += "Ordering paused" to
            "Online ordering is paused by the pharmacy right now. " +
            "Please call the shop and we will help you directly."
    }
    sections += "Your address" to
        "Save your address once (with an optional map pin) and it fills " +
        "checkout automatically. Saved addresses stay on your phone. " +
        "Please keep your phone reachable so the pharmacy can confirm."
    return sections
}

private fun returnSections(state: UiState): List<Pair<String, String>> {
    val p = state.catalogue.profile
    return listOf(
        "Wrong or damaged item" to
            "If anything in your order is wrong, damaged, or not what you " +
            "asked for, contact the pharmacy as soon as you receive it" +
            if (p.contactPhone.isNotBlank()) " on ${p.contactPhone}" else "" +
            " and we will put it right.",
        "Medicine safety" to
            "For your safety, medicines that have left the pharmacy can " +
            "only be taken back after the pharmacist checks them. Opened, " +
            "used, or improperly stored medicines cannot be resold and " +
            "may not be returnable.",
        "Controlled medicines" to
            "Controlled (narcotic) medicines supplied against a prescription " +
            "cannot be returned once dispensed, except where the pharmacy " +
            "made an error.",
        "Refunds" to
            "Where a return is accepted, the pharmacy will agree the " +
            "replacement or refund with you directly at the counter or on " +
            "your next delivery.",
    )
}

private fun privacySections(state: UiState): List<Pair<String, String>> {
    val p = state.catalogue.profile
    return listOf(
        "What we collect" to
            "Your name, mobile number, optional email, and the delivery " +
            "address you enter at checkout. Browsing medicines needs no account.",
        "Why" to
            "To verify your mobile number on WhatsApp, confirm and deliver " +
            "your order, and contact you about it. Your details are used " +
            "by ${p.name} for your order — they are not sold.",
        "Prescriptions" to
            "A prescription photo or PDF is uploaded only when your cart " +
            "contains a controlled (narcotic) medicine, so the pharmacist " +
            "can verify it before supplying. It is not shared publicly.",
        "Your choices" to
            "You can browse as a guest without an account. To ask about " +
            "your details, contact the pharmacy" +
            if (p.contactPhone.isNotBlank()) " on ${p.contactPhone}." else ".",
    )
}

private fun termsSections(state: UiState): List<Pair<String, String>> {
    val p = state.catalogue.profile
    return listOf(
        "Ordering" to
            "Orders placed in the app are confirmed by ${p.name} on your " +
            "mobile number before packing. Availability shown in the app " +
            "is Available / Not Available; the pharmacy confirms the final " +
            "items and total with you.",
        "Prescriptions" to
            "All medicines are listed. A valid prescription is required " +
            "only for controlled (narcotic) medicines, and none are " +
            "supplied without one. Keep the original prescription ready " +
            "for verification.",
        "Payment" to
            "Pay cash on delivery, or at the counter for pickup. " +
            feeSentence(state),
        "Prices" to
            "Prices are shown per unit or per pack as labelled. The final " +
            "total, including any delivery fee, is confirmed by the pharmacy.",
    )
}

@Composable
private fun FaqScreen(state: UiState) {
    val p = state.catalogue.profile
    val faqs = listOf(
        "Do I need an account to browse?" to
            "No. Browse, search, and fill your cart as a guest. You only " +
            "login (mobile number verified on WhatsApp) when you place an order.",
        "Which medicines need a prescription?" to
            "Only controlled (narcotic) medicines. Upload a clear photo or " +
            "PDF of the prescription at checkout; the pharmacist verifies " +
            "it before supplying.",
        "How do I pay?" to
            "Cash on delivery, or pay at the counter if you pick up. " +
            feeSentence(state),
        "How will I know my order status?" to
            "After ordering, the My order screen shows live stages: " +
            "Received, Invoice generated / Packed, Dispatched, Delivered. " +
            "Pull down to refresh any time.",
        "What if a medicine shows Not Available?" to
            "It is out of stock right now. Call or WhatsApp the pharmacy" +
            if (p.contactPhone.isNotBlank()) " on ${p.contactPhone}" else "" +
            " — we may be able to arrange it or suggest an alternative.",
        "Can I pick up from the shop?" to
            "Yes — choose pickup at checkout and pay at the counter" +
            if (p.address.isNotBlank()) " (${p.address})." else ".",
    )
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(CityDimens.screenPadding),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        faqs.forEach { (question, answer) ->
            Card(
                colors = CardDefaults.cardColors(containerColor = Color.White),
                shape = RoundedCornerShape(16.dp),
                border = BorderStroke(1.dp, CityBorder),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(16.dp)) {
                    Text(
                        question,
                        color = CityHeading,
                        fontWeight = FontWeight.ExtraBold,
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Spacer(Modifier.height(4.dp))
                    Text(answer, color = CityInactive, style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun OurShopScreen(state: UiState, viewModel: AppViewModel) {
    val p = state.catalogue.profile
    val openWhatsApp = rememberWhatsAppOpener()
    val openCall = rememberCallOpener()
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(CityDimens.screenPadding),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Card(
            colors = CardDefaults.cardColors(containerColor = CityGreen),
            shape = RoundedCornerShape(16.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.padding(20.dp)) {
                Surface(color = Color.White, shape = RoundedCornerShape(14.dp)) {
                    CityPharmacyLogo(
                        Modifier.height(42.dp).padding(horizontal = 12.dp, vertical = 6.dp),
                        contentDescription = p.name,
                    )
                }
                Spacer(Modifier.height(12.dp))
                Text(
                    p.name,
                    color = Color.White,
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.ExtraBold,
                )
                if (p.tagline.isNotBlank()) {
                    Text(p.tagline, color = Color.White.copy(alpha = 0.88f))
                }
                when (p.openNow) {
                    true -> Text("Open now", color = CityGoldSoft, fontWeight = FontWeight.Bold)
                    false -> Text("Closed now", color = CityGoldSoft, fontWeight = FontWeight.Bold)
                    null -> {}
                }
            }
        }
        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            shape = RoundedCornerShape(16.dp),
            border = BorderStroke(1.dp, CityBorder),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                Modifier.padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                if (p.address.isNotBlank()) {
                    ShopDetailRow(Icons.Filled.Place, "Address", p.address)
                }
                if (p.contactPhone.isNotBlank()) {
                    ShopDetailRow(Icons.Filled.Call, "Phone / WhatsApp", p.contactPhone)
                }
                if (p.hoursLabel.isNotBlank()) {
                    ShopDetailRow(Icons.Filled.Schedule, "Shop hours", p.hoursLabel)
                }
                if (p.pharmacistHours.isNotBlank()) {
                    ShopDetailRow(
                        Icons.Filled.Schedule,
                        "Pharmacist hours",
                        p.pharmacistHours,
                    )
                }
                if (p.licenseNumber.isNotBlank()) {
                    ShopDetailRow(
                        Icons.Filled.Description,
                        "Licence number",
                        p.licenseNumber,
                    )
                }
                if (p.deliveryAreasNote.isNotBlank()) {
                    ShopDetailRow(
                        Icons.Filled.LocalShipping,
                        "Delivery areas",
                        p.deliveryAreasNote,
                    )
                }
                ShopDetailRow(Icons.Filled.LocalShipping, "Delivery", feeSentence(state))
                if (p.address.isBlank() && p.contactPhone.isBlank() &&
                    p.hoursLabel.isBlank()
                ) {
                    Text(
                        "Shop details will appear here once the pharmacy " +
                            "publishes them.",
                        color = CityInactive,
                    )
                }
            }
        }
        if (p.contactPhone.isNotBlank()) {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.weight(1f)) {
                    PrimaryButton("WhatsApp", onClick = {
                        openWhatsApp(
                            p.contactPhone,
                            "Assalam-o-Alaikum, I have a question.",
                        )
                    })
                }
                Box(Modifier.weight(1f)) {
                    SecondaryButton("Call shop", onClick = { openCall(p.contactPhone) })
                }
            }
        }
        val mapsUrl = com.citypharmacy.customer.model.AddressBook.mapsUrl(
            p.latitude, p.longitude, p.address,
        )
        if (mapsUrl != null) {
            val context = androidx.compose.ui.platform.LocalContext.current
            SecondaryButton("View on map", onClick = {
                openExternalUrl(context, mapsUrl)
            })
        }
        TalkToPharmacistCard(state)
        SecondaryButton("Browse medicines", onClick = { viewModel.openCategory("All") })
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun ShopDetailRow(icon: ImageVector, label: String, value: String) {
    Row(verticalAlignment = Alignment.Top) {
        Surface(color = CityGreenSoft, shape = RoundedCornerShape(50)) {
            Icon(
                icon,
                contentDescription = null,
                tint = CityGreen,
                modifier = Modifier.padding(9.dp).size(19.dp),
            )
        }
        Spacer(Modifier.width(12.dp))
        Column {
            Text(label, color = CityInactive, style = MaterialTheme.typography.labelMedium)
            Text(value, color = CityHeading, fontWeight = FontWeight.Bold)
        }
    }
}

@Composable
private fun FeedbackScreen(state: UiState, viewModel: AppViewModel) {
    val p = state.catalogue.profile
    val openWhatsApp = rememberWhatsAppOpener()
    var isComplaint by remember { mutableStateOf(false) }
    var name by remember { mutableStateOf(state.account?.name ?: "") }
    var phone by remember { mutableStateOf(state.account?.phoneE164 ?: "") }
    var message by remember { mutableStateOf("") }
    var sentNote by remember { mutableStateOf<String?>(null) }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(CityDimens.screenPadding),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text(
            "Tell us how we did",
            style = MaterialTheme.typography.titleLarge,
            color = CityHeading,
            fontWeight = FontWeight.ExtraBold,
        )
        Text(
            "Submit sends your message to the shop desk. If that is " +
                "not available, WhatsApp opens with it ready to send.",
            color = CityInactive,
            style = MaterialTheme.typography.bodyMedium,
        )
        Row(verticalAlignment = Alignment.CenterVertically) {
            RadioButton(selected = !isComplaint, onClick = { isComplaint = false })
            Text("Feedback", modifier = Modifier.clickable { isComplaint = false })
            Spacer(Modifier.width(18.dp))
            RadioButton(selected = isComplaint, onClick = { isComplaint = true })
            Text("Complaint", modifier = Modifier.clickable { isComplaint = true })
        }
        OutlinedTextField(
            name, { name = it },
            label = { Text("Your name") },
            modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(),
            singleLine = true,
            shape = RoundedCornerShape(CityDimens.fieldRadius),
        )
        OutlinedTextField(
            phone, { phone = it },
            label = { Text("Mobile number") },
            modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(),
            singleLine = true,
            shape = RoundedCornerShape(CityDimens.fieldRadius),
            keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(
                keyboardType = androidx.compose.ui.text.input.KeyboardType.Phone,
            ),
        )
        OutlinedTextField(
            message, { message = it },
            label = { Text(if (isComplaint) "What went wrong? *" else "Your feedback *") },
            modifier = Modifier.fillMaxWidth().height(140.dp).keepVisibleOnFocus(),
            shape = RoundedCornerShape(CityDimens.fieldRadius),
        )
        if (p.contactPhone.isBlank()) {
            Surface(color = CityGoldSoft, shape = RoundedCornerShape(14.dp)) {
                Text(
                    "The shop has not published a WhatsApp number yet, so " +
                        "feedback cannot be sent from the app. Please tell " +
                        "us at the counter.",
                    color = CityGold,
                    modifier = Modifier.padding(14.dp),
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
        }
        // Submit: desk relay first (verified account); WhatsApp
        // fallback with the message prefilled.
        PrimaryButton(
            text = "Submit",
            enabled = message.isNotBlank(),
            onClick = {
                sentNote = "Sending…"
                viewModel.submitFeedback(isComplaint, name, phone, message) { ok ->
                    sentNote = if (ok) {
                        message = ""
                        "Sent — the shop will see it on their desk. Thank you."
                    } else if (p.contactPhone.isNotBlank()) {
                        val text = com.citypharmacy.customer.model
                            .FeedbackMessage.build(
                                isComplaint, p.name, name, phone, message,
                            )
                        if (openWhatsApp(p.contactPhone, text)) {
                            "Opening WhatsApp — press send there to deliver your message."
                        } else {
                            "Could not send. Please tell us at the counter."
                        }
                    } else {
                        "Could not send. Please tell us at the counter."
                    }
                }
            },
        )
        SecondaryButton(
            text = "WhatsApp",
            enabled = p.contactPhone.isNotBlank(),
            onClick = {
                val text = if (message.isNotBlank()) {
                    com.citypharmacy.customer.model.FeedbackMessage.build(
                        isComplaint, p.name, name, phone, message,
                    )
                } else {
                    "Assalam-o-Alaikum, I have " +
                        if (isComplaint) "a complaint." else "some feedback."
                }
                sentNote = if (openWhatsApp(p.contactPhone, text)) {
                    "Opening WhatsApp — press send there to deliver your message."
                } else {
                    "WhatsApp could not be opened on this phone."
                }
            },
        )
        sentNote?.let {
            Text(it, color = CityGreen, style = MaterialTheme.typography.bodyMedium)
        }
        Spacer(Modifier.height(16.dp))
    }
}

// ------------------------------------------------------- favourites etc.

@Composable
fun FavouritesScreen(viewModel: AppViewModel) {
    Centered {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Surface(color = Color(0xFFFCE7F3), shape = RoundedCornerShape(50)) {
                Icon(
                    Icons.Filled.FavoriteBorder,
                    contentDescription = null,
                    tint = CityHeart,
                    modifier = Modifier.padding(18.dp).size(34.dp),
                )
            }
            Spacer(Modifier.height(16.dp))
            Text(
                "No favourites yet",
                style = MaterialTheme.typography.titleLarge,
                color = CityHeading,
            )
            Spacer(Modifier.height(6.dp))
            Text(
                "Your favourite medicines will live here for quick reordering. " +
                    "Until then, search or browse the full list — it takes seconds.",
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
}

/**
 * PRESCRIPTION tab, Phase 4: 3 steps Upload -> Notification ->
 * Delivery, Gallery/Camera/PDF tiles reusing the exact checkout
 * upload flow (attachments carry into checkout), the clear-image
 * guide, saved prescription references (local), and Talk to
 * Pharmacist. Policy unchanged: only controlled (narcotic)
 * medicines need a prescription, and none are supplied without one;
 * the order itself is placed at checkout with the medicine in cart.
 */
@Composable
fun PrescriptionTabScreen(state: UiState, viewModel: AppViewModel) {
    var refText by remember {
        mutableStateOf(state.savedPrescriptionRefs.firstOrNull() ?: "")
    }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(CityDimens.screenPadding),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Column {
            Text(
                "Order with a prescription",
                style = MaterialTheme.typography.headlineSmall,
                color = CityHeading,
            )
            Spacer(Modifier.height(6.dp))
            Text(
                "Only controlled (narcotic) medicines need a prescription. " +
                    "Upload it here or at checkout — the pharmacist " +
                    "verifies it before supplying. Every other medicine " +
                    "can be ordered without one.",
                color = CityInactive,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        // 3 steps: Upload -> Notification -> Delivery
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.Top,
        ) {
            PrescriptionStep(Icons.Filled.UploadFile, "1. Upload")
            PrescriptionStep(Icons.Filled.NotificationsActive, "2. Notification")
            PrescriptionStep(Icons.Filled.LocalShipping, "3. Delivery")
        }
        Text(
            "Upload your prescription, the pharmacy confirms on WhatsApp " +
                "and your order status updates in the app, then your " +
                "medicines are delivered (or ready for pickup).",
            color = CityInactive,
            style = MaterialTheme.typography.bodySmall,
        )

        NoticeCard(state, viewModel)
        PrescriptionWarningCard(state)

        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            shape = RoundedCornerShape(16.dp),
            border = BorderStroke(1.dp, CityBorder),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                Modifier.padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    "Upload prescription",
                    style = MaterialTheme.typography.titleMedium,
                    color = CityGreen,
                    fontWeight = FontWeight.ExtraBold,
                )
                if (!state.isRegistered) {
                    Text(
                        "Login with your WhatsApp-verified mobile number " +
                            "to upload — the prescription is stored " +
                            "privately for the pharmacist, with no public link.",
                        color = CityInactive,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    PrimaryButton("Login to upload", onClick = {
                        viewModel.requestAuth(Screen.PRESCRIPTION)
                    })
                }
                PrescriptionUploadSection(
                    attachments = state.prescriptionAttachments,
                    error = state.prescriptionError,
                    onAddFiles = { uris, localPath, fallbackContentType ->
                        viewModel.addPrescriptionFiles(uris, localPath, fallbackContentType)
                    },
                    onReplaceFile = { attachmentId, uri, localPath, fallbackContentType ->
                        viewModel.replacePrescriptionFile(
                            attachmentId, uri, localPath, fallbackContentType
                        )
                    },
                    onRemoveFile = viewModel::removePrescriptionFile,
                    onRetryUpload = viewModel::retryPrescriptionUpload,
                    onCancelUpload = viewModel::cancelPrescriptionUpload,
                    onClearError = viewModel::clearPrescriptionError,
                    showSourceTiles = true,
                )
                if (state.prescriptionAttachments.isNotEmpty()) {
                    Text(
                        "Attached here, it carries into checkout " +
                            "automatically when your cart needs it.",
                        color = CityGreenDark,
                        fontWeight = FontWeight.Bold,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        }

        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            shape = RoundedCornerShape(16.dp),
            border = BorderStroke(1.dp, CityBorder),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                Modifier.padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    "Prescription reference",
                    style = MaterialTheme.typography.titleMedium,
                    color = CityGreen,
                    fontWeight = FontWeight.ExtraBold,
                )
                Text(
                    "Save it on this phone so checkout fills it for you " +
                        "(e.g. doctor name + date, or prescription no.).",
                    color = CityInactive,
                    style = MaterialTheme.typography.bodySmall,
                )
                OutlinedTextField(
                    refText, { refText = it },
                    label = { Text("Prescription reference") },
                    modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(),
                    singleLine = true,
                    shape = RoundedCornerShape(CityDimens.fieldRadius),
                )
                SecondaryButton(
                    "Save reference",
                    enabled = refText.isNotBlank(),
                    onClick = { viewModel.savePrescriptionRef(refText) },
                )
                state.savedPrescriptionRefs.forEach { ref ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            Icons.Filled.Description, null, tint = CityGreen,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            ref,
                            modifier = Modifier.weight(1f)
                                .clickable { refText = ref },
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        TextButton(onClick = { viewModel.deletePrescriptionRef(ref) }) {
                            Text("Remove")
                        }
                    }
                }
            }
        }

        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            shape = RoundedCornerShape(16.dp),
            border = BorderStroke(1.dp, CityBorder),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                Modifier.padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    "Prescription guide",
                    style = MaterialTheme.typography.titleMedium,
                    color = CityGreen,
                    fontWeight = FontWeight.ExtraBold,
                )
                listOf(
                    "Clear, readable image — no blur or shadows",
                    "Doctor's name and details visible",
                    "Prescription date visible",
                    "Patient name visible",
                    "Medicine name and dosage visible",
                    "Keep the original prescription ready for verification",
                ).forEach { line ->
                    Row(verticalAlignment = Alignment.Top) {
                        Icon(
                            Icons.Filled.CheckCircle,
                            contentDescription = null,
                            tint = CityGreen,
                            modifier = Modifier.size(19.dp),
                        )
                        Spacer(Modifier.width(10.dp))
                        Text(line, color = CityHeading, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }

        TalkToPharmacistCard(state)

        if (state.requiresPrescription) {
            PrimaryButton("Go to checkout", onClick = { viewModel.go(Screen.CHECKOUT) })
        }
        PrimaryButton(
            "Browse medicines",
            onClick = { viewModel.openCategory("All") },
        )
        Spacer(Modifier.height(16.dp))
    }
}

@Composable
private fun PrescriptionStep(icon: ImageVector, label: String) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        Surface(color = CityGreenSoft, shape = RoundedCornerShape(50)) {
            Icon(
                icon,
                contentDescription = null,
                tint = CityGreen,
                modifier = Modifier.padding(14.dp).size(26.dp),
            )
        }
        Spacer(Modifier.height(8.dp))
        Text(
            label,
            textAlign = TextAlign.Center,
            style = MaterialTheme.typography.labelMedium,
            color = CityHeading,
        )
    }
}
