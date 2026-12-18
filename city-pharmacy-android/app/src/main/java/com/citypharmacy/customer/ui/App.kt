package com.citypharmacy.customer.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Medication
import androidx.compose.material.icons.filled.Remove
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.ShoppingCart
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material.icons.filled.Chat
import androidx.compose.material.icons.filled.LocalOffer
import androidx.compose.material.icons.filled.LocalShipping
import androidx.compose.material.icons.filled.ReceiptLong
import androidx.compose.material.icons.filled.Storefront
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.rememberDrawerState
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.CustomerDetails
import com.citypharmacy.customer.model.Fulfilment
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.QuantitySelection
import com.citypharmacy.customer.model.SellOption
import com.citypharmacy.customer.model.InfoPage
import com.citypharmacy.customer.model.ShellLogic
import com.citypharmacy.customer.model.formatRs
import kotlinx.coroutines.launch

@Composable
fun CityPharmacyApp(viewModel: AppViewModel, firebaseConfigured: Boolean) {
    // In-app updater: silent check on start, dialog over every screen
    // (auth included) without blocking the flow underneath; Later is
    // remembered per version. See ui/UpdateDialog.kt.
    val updateController = rememberUpdateController()
    LaunchedEffect(Unit) { updateController.silentCheck() }
    Box(Modifier.fillMaxSize()) {
        CityPharmacyContent(viewModel, firebaseConfigured, updateController)
        UpdateDialogs(updateController)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CityPharmacyContent(
    viewModel: AppViewModel,
    firebaseConfigured: Boolean,
    updateController: UpdateController,
) {
    val state by viewModel.state.collectAsState()

    if (!firebaseConfigured) {
        NotConfiguredScreen()
        return
    }

    if (!state.authReady) {
        Column(
            Modifier.fillMaxSize().background(CityGreen).padding(24.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Surface(color = Color.White, shape = RoundedCornerShape(24.dp), shadowElevation = 6.dp) {
                CityPharmacyLogo(
                    Modifier.widthIn(max = CityDimens.logoMaxWidth).fillMaxWidth(0.82f)
                        .padding(horizontal = 20.dp, vertical = 14.dp)
                )
            }
            Spacer(Modifier.height(24.dp))
            Text(
                "Medicines, ordered simply.",
                color = Color.White,
                style = MaterialTheme.typography.headlineSmall,
            )
            Spacer(Modifier.height(8.dp))
            Text(
                "Preparing your pharmacy…",
                color = Color.White.copy(alpha = 0.85f),
                style = MaterialTheme.typography.bodyMedium,
            )
            Spacer(Modifier.height(24.dp))
            CircularProgressIndicator(color = CityGoldSoft)
        }
        return
    }

    // First launch only: 3-slide onboarding, skippable, persisted.
    if (ShellLogic.shouldShowOnboarding(state.onboardingSeen)) {
        OnboardingScreen(onDone = viewModel::completeOnboarding)
        return
    }

    // Phase 1 shell: guest browsing is the default. Login is a screen
    // the auth gate opens (checkout / prescription / account), never a
    // wall in front of the catalogue.
    val drawerState = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val mainScreens = setOf(
        Screen.HOME, Screen.DEALS, Screen.PRESCRIPTION, Screen.ACCOUNT,
    )
    ModalNavigationDrawer(
        drawerState = drawerState,
        gesturesEnabled = state.screen in mainScreens,
        drawerContent = {
            ModalDrawerSheet(
                drawerContainerColor = Color.White,
                modifier = Modifier.width(320.dp),
            ) {
                CityDrawerContent(state, viewModel) {
                    scope.launch { drawerState.close() }
                }
            }
        },
    ) {
        Scaffold(
            containerColor = CityBackground,
            topBar = {
                when (state.screen) {
                    Screen.HOME, Screen.DEALS, Screen.PRESCRIPTION, Screen.ACCOUNT ->
                        CityHeader(
                            state = state,
                            onMenu = { scope.launch { drawerState.open() } },
                            onDeliverTo = { viewModel.openInfo(InfoPage.DELIVERY) },
                            onFavourites = { viewModel.go(Screen.FAVOURITES) },
                        )
                    Screen.AUTH -> Unit // auth screen carries its own back + title
                    else -> CitySubHeader(
                        title = when (state.screen) {
                            Screen.PRODUCTS -> "Medicines"
                            Screen.CART -> "Your cart"
                            Screen.CHECKOUT -> "Checkout"
                            Screen.STATUS -> "My order"
                            Screen.INFO -> state.infoPage.title
                            Screen.FAVOURITES -> "Favourites"
                            else -> state.catalogue.profile.name
                        },
                        onBack = {
                            viewModel.go(
                                when (state.screen) {
                                    Screen.CHECKOUT -> Screen.CART
                                    Screen.CART, Screen.PRODUCTS,
                                    Screen.INFO, Screen.FAVOURITES -> Screen.HOME
                                    Screen.STATUS -> Screen.ACCOUNT
                                    else -> Screen.HOME
                                }
                            )
                        },
                    )
                }
            },
            bottomBar = { CityBottomNav(state, viewModel) },
        ) { padding ->
            Box(Modifier.fillMaxSize().padding(padding).imePadding()) {
                ResponsiveContent {
                    when (state.screen) {
                        Screen.HOME -> HomeScreen(state, viewModel)
                        Screen.DEALS -> DealsScreen(state, viewModel)
                        Screen.PRODUCTS -> ProductsScreen(state, viewModel)
                        Screen.CART -> CartScreen(state, viewModel)
                        Screen.CHECKOUT -> CheckoutScreen(state, viewModel)
                        Screen.PRESCRIPTION -> PrescriptionTabScreen(state, viewModel)
                        Screen.STATUS -> StatusScreen(state, viewModel)
                        Screen.ACCOUNT -> AccountScreen(state, viewModel, updateController)
                        Screen.INFO -> InfoScreen(state, viewModel)
                        Screen.FAVOURITES -> FavouritesScreen(viewModel)
                        Screen.AUTH -> AuthGate(state, viewModel)
                    }
                }
            }
        }
    }
}

@Composable
private fun NotConfiguredScreen() {
    Column(
        Modifier.fillMaxSize().background(CityGreen).padding(24.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Surface(color = Color.White, shape = RoundedCornerShape(16.dp)) {
            CityPharmacyLogo(Modifier.fillMaxWidth().padding(20.dp))
        }
        Spacer(Modifier.height(16.dp))
        Text(
            "Firebase is not configured yet.\n\n" +
                "Add the real google-services.json (from the Firebase console, " +
                "Android app for this package) into the app/ folder and rebuild. " +
                "See README.md — no fake key is bundled with this source.",
            color = Color.White.copy(alpha = 0.9f),
        )
    }
}

// ---------------------------------------------------------------- products

@Composable
private fun ProductsScreen(state: UiState, viewModel: AppViewModel) {
    var quantityFor by remember { mutableStateOf<Product?>(null) }

    Column(Modifier.fillMaxSize()) {
        Column(Modifier.padding(horizontal = CityDimens.screenPadding, vertical = 14.dp)) {
            Text("What do you need today?", style = MaterialTheme.typography.headlineSmall)
            Spacer(Modifier.height(4.dp))
            Text(
                "Search by medicine or brand. Prices are per unit unless shown as a pack.",
                color = CityMuted,
                style = MaterialTheme.typography.bodyMedium,
            )
            Spacer(Modifier.height(14.dp))
            Surface(
                color = Color.White,
                shape = RoundedCornerShape(20.dp),
                shadowElevation = 3.dp,
                modifier = Modifier.fillMaxWidth(),
            ) {
                OutlinedTextField(
                    value = state.query,
                    onValueChange = viewModel::setQuery,
                    modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(),
                    placeholder = { Text("Search medicine, brand…") },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    keyboardActions = searchFieldActions(),
                    leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null, tint = CityGreen) },
                    singleLine = true,
                    shape = RoundedCornerShape(20.dp),
                )
            }
        }
        if (state.categories.size > 1) {
            Row(
                Modifier.horizontalScroll(rememberScrollState())
                    .padding(horizontal = CityDimens.screenPadding),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                state.categories.forEach { category ->
                    FilterChip(
                        selected = state.category == category,
                        onClick = { viewModel.setCategory(category) },
                        label = { Text(category) },
                        shape = RoundedCornerShape(50),
                    )
                }
            }
            Spacer(Modifier.height(10.dp))
        }

        when {
            state.loading -> Centered {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    CircularProgressIndicator(color = CityGreen)
                    Spacer(Modifier.height(12.dp))
                    Text("Loading medicines…", color = CityMuted)
                }
            }
            state.error != null -> Centered {
                EmptyStateCard(
                    title = "Medicines could not load",
                    body = state.error.orEmpty(),
                    action = "Try again",
                    onAction = viewModel::loadCatalogue,
                )
            }
            state.visibleProducts.isEmpty() -> Centered {
                EmptyStateCard(
                    title = if (state.catalogue.products.isEmpty()) "No medicines published yet" else "No match found",
                    body = if (state.catalogue.products.isEmpty())
                        "Please check again later. The pharmacy has not published its catalogue yet."
                    else "Try a shorter medicine or brand name.",
                    action = if (state.query.isNotBlank()) "Clear search" else null,
                    onAction = { viewModel.setQuery("") },
                )
            }
            else -> LazyVerticalGrid(
                columns = GridCells.Adaptive(minSize = 320.dp),
                contentPadding = PaddingValues(
                    start = CityDimens.screenPadding,
                    end = CityDimens.screenPadding,
                    bottom = 24.dp,
                ),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                modifier = Modifier.fillMaxSize(),
            ) {
                gridItems(state.visibleProducts, key = { it.id }) { product ->
                    val inCart = QuantitySelection.existingLine(state.cart, product)
                    ProductCard(product, inCartQty = inCart?.qty ?: 0,
                        inCartKind = inCart?.option?.kind) {
                        // Add always asks quantity first (unit by default).
                        if (product.sellOptions.isNotEmpty()) quantityFor = product
                    }
                }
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
fun EmptyStateCard(
    title: String,
    body: String,
    action: String? = null,
    onAction: () -> Unit = {},
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        elevation = CardDefaults.cardElevation(defaultElevation = 2.dp),
        shape = RoundedCornerShape(24.dp),
        modifier = Modifier.fillMaxWidth().widthIn(max = 420.dp),
    ) {
        Column(
            Modifier.padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Surface(color = CityGreenSoft, shape = RoundedCornerShape(50)) {
                Icon(
                    Icons.Filled.Medication,
                    contentDescription = null,
                    tint = CityGreen,
                    modifier = Modifier.padding(14.dp).size(30.dp),
                )
            }
            Spacer(Modifier.height(14.dp))
            Text(title, style = MaterialTheme.typography.titleLarge)
            Spacer(Modifier.height(6.dp))
            Text(body, color = CityMuted, style = MaterialTheme.typography.bodyMedium)
            if (action != null) {
                Spacer(Modifier.height(16.dp))
                Button(
                    onClick = onAction,
                    modifier = Modifier.fillMaxWidth().height(CityDimens.buttonHeight),
                    colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
                    shape = RoundedCornerShape(16.dp),
                ) { Text(action) }
            }
        }
    }
}

/**
 * Add -> quantity popup. Default is the UNIT quantity (Malik), with a
 * Unit/Pack toggle when both are sold. +/- quantity, live price
 * total, confirm adds to cart; reopening on a cart product edits it.
 */
@Composable
@OptIn(ExperimentalMaterial3Api::class)
fun QuantityPopup(
    product: Product,
    cart: List<CartLine>,
    onDismiss: () -> Unit,
    onConfirm: (SellOption, Int, String?) -> Unit,
) {
    val initial = remember(product.id) { QuantitySelection.initial(cart, product) }
        ?: return
    val existing = remember(product.id) { QuantitySelection.existingLine(cart, product) }
    var option by remember(product.id) { mutableStateOf(initial.first) }
    var qty by remember(product.id) { mutableStateOf(initial.second) }
    val options = product.sellOptions.sortedBy { if (it.kind == "unit") 0 else 1 }
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = Color.White,
        shape = RoundedCornerShape(topStart = CityDimens.sheetRadius, topEnd = CityDimens.sheetRadius),
    ) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 20.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                ProductImage(product)
                Spacer(Modifier.width(14.dp))
                Column(Modifier.weight(1f)) {
                    Text(product.name, style = MaterialTheme.typography.titleLarge)
                    val sub = listOf(product.formulation, product.packLabel, product.brand)
                        .filter { it.isNotBlank() }.joinToString(" · ")
                    if (sub.isNotBlank()) {
                        Text(sub, color = CityMuted, style = MaterialTheme.typography.bodySmall)
                    }
                    Spacer(Modifier.height(6.dp))
                    AvailabilityBadge(product.available)
                }
            }
            if (existing != null) {
                Surface(color = CityGreenSoft, shape = RoundedCornerShape(14.dp)) {
                    Text(
                        "Already in cart: ${existing.qty} × ${existing.option.label}",
                        color = CityGreenDark,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.padding(12.dp),
                    )
                }
            }
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Choose quantity type", style = MaterialTheme.typography.titleSmall)
                options.forEach { opt ->
                    val selected = option.kind == opt.kind
                    Surface(
                        color = if (selected) CityGreenSoft else Color.White,
                        shape = RoundedCornerShape(16.dp),
                        modifier = Modifier.fillMaxWidth()
                            .border(
                                width = if (selected) 2.dp else 1.dp,
                                color = if (selected) CityGreen else MaterialTheme.colorScheme.outlineVariant,
                                shape = RoundedCornerShape(16.dp),
                            )
                            .clickable { option = opt },
                    ) {
                        Row(
                            Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected = selected, onClick = { option = opt })
                            Column(Modifier.weight(1f)) {
                                Text(
                                    if (opt.kind == "unit") "Unit" else "Pack",
                                    fontWeight = FontWeight.Bold,
                                )
                                Text(opt.label, color = CityMuted, style = MaterialTheme.typography.bodySmall)
                            }
                            Text(formatRs(opt.price), fontWeight = FontWeight.Bold, color = CityGreen)
                        }
                    }
                }
            }
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column {
                    Text("Quantity", style = MaterialTheme.typography.titleSmall)
                    Text(
                        "${formatRs(option.price)} × $qty",
                        color = CityMuted,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                Surface(color = CityMint, shape = RoundedCornerShape(50)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        IconButton(
                            onClick = { qty = QuantitySelection.clampQty(qty - 1) },
                            enabled = qty > 1,
                        ) { Icon(Icons.Filled.Remove, contentDescription = "Decrease quantity") }
                        Text(
                            "$qty",
                            fontWeight = FontWeight.ExtraBold,
                            fontSize = 20.sp,
                            modifier = Modifier.widthIn(min = 40.dp),
                            textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                        )
                        IconButton(
                            onClick = { qty = QuantitySelection.clampQty(qty + 1) },
                            enabled = qty < QuantitySelection.MAX_QTY,
                        ) { Icon(Icons.Filled.Add, contentDescription = "Increase quantity") }
                    }
                }
            }
            Button(
                onClick = { onConfirm(option, qty, existing?.option?.kind) },
                enabled = product.available,
                modifier = Modifier.fillMaxWidth().height(52.dp),
                colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
                shape = RoundedCornerShape(16.dp),
            ) {
                Text(
                    if (existing != null)
                        "Update cart · ${formatRs(QuantitySelection.lineTotal(option, qty))}"
                    else
                        "Add to cart · ${formatRs(QuantitySelection.lineTotal(option, qty))}"
                )
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                if (existing != null) {
                    TextButton(onClick = { onConfirm(existing.option, 0, existing.option.kind) }) {
                        Text("Remove from cart", color = MaterialTheme.colorScheme.error)
                    }
                } else {
                    Spacer(Modifier.width(1.dp))
                }
                TextButton(onClick = onDismiss) { Text("Cancel") }
            }
        }
    }
}

@Composable
@OptIn(ExperimentalLayoutApi::class)
fun ProductCard(
    product: Product,
    inCartQty: Int = 0,
    inCartKind: String? = null,
    onAdd: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        elevation = CardDefaults.cardElevation(defaultElevation = 2.dp),
        shape = RoundedCornerShape(CityDimens.cardRadius),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.Top) {
                ProductImage(product)
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        product.name,
                        style = MaterialTheme.typography.titleMedium,
                        maxLines = 2,
                    )
                    val sub = listOf(product.formulation, product.packLabel, product.brand)
                        .filter { it.isNotBlank() }.joinToString(" · ")
                    if (sub.isNotBlank()) {
                        Text(sub, color = CityMuted, style = MaterialTheme.typography.bodySmall)
                    }
                    Spacer(Modifier.height(8.dp))
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        AvailabilityBadge(product.available)
                        if (product.requiresPrescription) {
                            Surface(color = CityGoldSoft, shape = RoundedCornerShape(50)) {
                                Text(
                                    "Prescription required",
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                    fontSize = 12.sp, color = CityGold, fontWeight = FontWeight.Bold,
                                )
                            }
                        }
                    }
                }
            }
            Row(
                Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(Modifier.weight(1f)) {
                    val unitOpt = product.sellOptions.firstOrNull { it.kind == "unit" }
                    val packOpt = product.sellOptions.firstOrNull { it.kind == "pack" }
                    Text(
                        when {
                            unitOpt != null -> "${formatRs(unitOpt.price)} / unit"
                            packOpt != null -> "${formatRs(packOpt.price)} / pack"
                            else -> product.displayPrice?.let { formatRs(it) } ?: "Price at counter"
                        },
                        fontWeight = FontWeight.ExtraBold,
                        color = CityGreen,
                        fontSize = 18.sp,
                    )
                    if (unitOpt != null && packOpt != null) {
                        Text(
                            "${formatRs(packOpt.price)} / pack",
                            fontSize = 12.sp, color = CityMuted,
                        )
                    }
                }
                Button(
                    onClick = onAdd,
                    enabled = product.available && product.sellOptions.isNotEmpty(),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = if (inCartQty > 0) CityGold else CityGreen
                    ),
                    shape = RoundedCornerShape(50),
                    contentPadding = PaddingValues(horizontal = 18.dp, vertical = 8.dp),
                    modifier = Modifier.heightIn(min = CityDimens.touchTarget),
                ) {
                    Icon(Icons.Filled.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(
                        if (inCartQty > 0) "$inCartQty ${inCartKind ?: ""} · Edit".trim()
                        else "Add"
                    )
                }
            }
        }
    }
}

@Composable
fun ProductImage(product: Product) {
    Box(
        Modifier.size(CityDimens.productImage).clip(RoundedCornerShape(18.dp)).background(CityGreenSoft),
        contentAlignment = Alignment.Center,
    ) {
        if (product.imageUrl.isNotBlank()) {
            AsyncImage(
                model = product.imageUrl,
                contentDescription = product.name,
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop,
            )
        } else {
            // Name placeholder — never a guessed pack image.
            Text(
                product.name.trim().firstOrNull()?.uppercase() ?: "?",
                fontSize = 30.sp, fontWeight = FontWeight.ExtraBold, color = CityGreen,
            )
        }
    }
}

@Composable
fun AvailabilityBadge(available: Boolean) {
    Surface(
        color = if (available) CityGreenSoft else Color(0xFFF3E2E2),
        shape = RoundedCornerShape(50),
    ) {
        Text(
            if (available) "Available" else "Not Available",
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            fontSize = 12.sp,
            color = if (available) CityGreen else Color(0xFF9B2C2C),
            fontWeight = FontWeight.Bold,
        )
    }
}

// -------------------------------------------------------------------- cart

@Composable
private fun CartScreen(state: UiState, viewModel: AppViewModel) {
    if (state.cart.isEmpty()) {
        Centered {
            EmptyStateCard(
                title = "Your cart is empty",
                body = "Add medicines from the catalogue and they will appear here with quantity and total.",
                action = "Browse medicines",
                onAction = { viewModel.go(Screen.PRODUCTS) },
            )
        }
        return
    }
    Column(Modifier.fillMaxSize()) {
        Column(Modifier.padding(horizontal = CityDimens.screenPadding, vertical = 14.dp)) {
            Text("Review your medicines", style = MaterialTheme.typography.headlineSmall)
            Text(
                "${state.cartCount} item${if (state.cartCount == 1) "" else "s"} · adjust quantity before checkout",
                color = CityMuted,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        LazyColumn(
            Modifier.weight(1f),
            contentPadding = PaddingValues(CityDimens.screenPadding),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            items(state.cart, key = { it.key }) { line ->
                CartLineCard(line) { qty -> viewModel.setQty(line, qty) }
            }
        }
        Surface(
            color = CityGreen,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
            shadowElevation = 10.dp,
        ) {
            Column(Modifier.padding(18.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Total", fontWeight = FontWeight.Bold, fontSize = 17.sp, color = Color.White)
                    Text(formatRs(state.cartTotal), fontWeight = FontWeight.ExtraBold,
                        fontSize = 20.sp, color = Color.White)
                }
                Text(
                    "Delivery fee (if any) is confirmed by the pharmacy.",
                    fontSize = 12.sp, color = Color.White.copy(alpha = 0.85f),
                )
                Spacer(Modifier.height(10.dp))
                Button(
                    onClick = { viewModel.go(Screen.CHECKOUT) },
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = Color.White,
                        contentColor = CityGreenDark,
                    ),
                    shape = RoundedCornerShape(16.dp),
                ) {
                    Text(
                        if (state.isRegistered) "CHECKOUT"
                        else "LOGIN & CHECKOUT",
                        fontWeight = FontWeight.Bold,
                    )
                }
            }
        }
    }
}

@Composable
private fun CartLineCard(line: CartLine, onQty: (Int) -> Unit) {
    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        elevation = CardDefaults.cardElevation(defaultElevation = 2.dp),
        shape = RoundedCornerShape(CityDimens.cardRadius),
    ) {
        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            ProductImage(line.product)
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(line.product.name, fontWeight = FontWeight.Bold)
                Text(
                    "${line.option.label} · ${formatRs(line.option.price)}",
                    fontSize = 13.sp, color = CityMuted,
                )
                if (line.product.requiresPrescription) {
                    Text("Prescription required", fontSize = 12.sp,
                        color = CityGold, fontWeight = FontWeight.Bold)
                }
                Text(formatRs(line.lineTotal), fontWeight = FontWeight.Bold, color = CityGreen)
            }
            Surface(color = CityMint, shape = RoundedCornerShape(50)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = { onQty(line.qty - 1) }) {
                        Icon(Icons.Filled.Remove, contentDescription = "Decrease")
                    }
                    Text("${line.qty}", fontWeight = FontWeight.ExtraBold, modifier = Modifier.widthIn(min = 28.dp), textAlign = androidx.compose.ui.text.style.TextAlign.Center)
                    IconButton(onClick = { onQty(line.qty + 1) }) {
                        Icon(Icons.Filled.Add, contentDescription = "Increase")
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------- checkout

@Composable
@OptIn(ExperimentalLayoutApi::class)
private fun CheckoutScreen(state: UiState, viewModel: AppViewModel) {
    var name by remember { mutableStateOf(state.account?.name ?: "") }
    var phone by remember { mutableStateOf(state.account?.phoneE164 ?: "") }
    var address by remember { mutableStateOf("") }
    var area by remember { mutableStateOf("") }
    var prescriptionRef by remember { mutableStateOf("") }
    var fulfilment by remember { mutableStateOf(Fulfilment.DELIVERY) }
    var formError by remember { mutableStateOf<String?>(null) }

    val placeOrder = {
        formError = when {
            !state.catalogue.profile.orderingEnabled ->
                "Online ordering is paused by the pharmacy right now. Please call the pharmacy to place your order."
            name.isBlank() -> "Please enter your name."
            phone.trim().length < 10 -> "Please enter a valid mobile number."
            fulfilment == Fulfilment.DELIVERY && address.isBlank() ->
                "Please enter your delivery address."
            state.cartHasNarcotic && prescriptionRef.isBlank() ->
                "A prescription reference is required for the controlled medicine in your cart."
            state.cartHasNarcotic && state.uploadedPrescriptionFiles.isEmpty() ->
                "Please attach a photo or PDF of your prescription for the controlled medicine in your cart."
            state.cartHasNarcotic && state.hasUnfinishedPrescriptionUploads ->
                "Please wait for the prescription upload to finish — or retry/remove any failed file."
            else -> null
        }
        if (formError == null) {
            viewModel.submitOrder(
                customer = CustomerDetails(name, phone, address, area),
                fulfilment = fulfilment,
                prescriptionRefs = prescriptionRef
                    .split('\n', ',').map { it.trim() }.filter { it.isNotEmpty() },
            )
        }
    }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(CityDimens.screenPadding),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Column {
            Text("Almost done", style = MaterialTheme.typography.headlineSmall)
            Text(
                "Choose delivery or pickup, confirm your details, then place the order.",
                color = CityMuted,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf("1  Details", "2  Confirm", "3  Pharmacy calls").forEachIndexed { index, label ->
                Surface(
                    color = if (index == 0) CityGreen else CityGreenSoft,
                    shape = RoundedCornerShape(50),
                ) {
                    Text(
                        label,
                        color = if (index == 0) Color.White else CityGreenDark,
                        style = MaterialTheme.typography.labelMedium,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                    )
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Fulfilment.entries.forEach { option ->
                val selected = fulfilment == option
                Surface(
                    color = if (selected) CityGreenSoft else Color.White,
                    shape = RoundedCornerShape(18.dp),
                    modifier = Modifier.weight(1f)
                        .border(
                            width = if (selected) 2.dp else 1.dp,
                            color = if (selected) CityGreen else MaterialTheme.colorScheme.outlineVariant,
                            shape = RoundedCornerShape(18.dp),
                        )
                        .clickable { fulfilment = option },
                ) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Icon(
                            if (option == Fulfilment.DELIVERY) Icons.Filled.LocalShipping
                            else Icons.Filled.Storefront,
                            contentDescription = null,
                            tint = CityGreen,
                        )
                        Text(option.label, fontWeight = FontWeight.Bold)
                        Text(
                            if (option == Fulfilment.DELIVERY) "Pay cash on delivery"
                            else "Pay at the counter",
                            color = CityMuted,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }
        }

        OutlinedTextField(name, { name = it }, label = { Text("Your name *") },
            modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
            keyboardActions = nextFieldActions())
        OutlinedTextField(
            phone, { phone = it }, label = { Text("Mobile number (verified)") },
            supportingText = { Text("Orders are placed from your verified mobile number") },
            modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius), readOnly = true,
            keyboardOptions = KeyboardOptions(
                imeAction = imeActionFor(
                    isLastField = fulfilment == Fulfilment.PICKUP && !state.cartHasNarcotic
                ),
                keyboardType = KeyboardType.Phone,
            ),
            keyboardActions = if (fulfilment == Fulfilment.PICKUP && !state.cartHasNarcotic)
                doneFieldActions { placeOrder() } else nextFieldActions(),
        )
        if (fulfilment == Fulfilment.DELIVERY) {
            OutlinedTextField(address, { address = it }, label = { Text("Delivery address *") },
                modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                keyboardActions = nextFieldActions())
            OutlinedTextField(area, { area = it }, label = { Text("Area / mohalla") },
                modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
                keyboardOptions = KeyboardOptions(
                    imeAction = imeActionFor(isLastField = !state.cartHasNarcotic)
                ),
                keyboardActions = if (state.cartHasNarcotic) nextFieldActions()
                    else doneFieldActions { placeOrder() })
        }

        if (state.cartHasNarcotic) {
            Surface(color = CityGoldSoft, shape = RoundedCornerShape(20.dp)) {
                Column(Modifier.padding(14.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Filled.Warning, null, tint = CityGold)
                        Spacer(Modifier.width(8.dp))
                        Text("Prescription required", fontWeight = FontWeight.Bold, color = CityGold)
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(
                        "Your cart contains a controlled (narcotic) medicine. " +
                            "It can only be supplied against a valid prescription. " +
                            "Attach a clear photo or PDF of the prescription, write " +
                            "the prescription reference, and keep the original " +
                            "prescription ready — the pharmacy will verify it before supplying.",
                        fontSize = 13.sp,
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        prescriptionRef, { prescriptionRef = it },
                        label = { Text("Prescription reference *") },
                        placeholder = { Text("e.g. Dr. name + date, or prescription no.") },
                        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                        keyboardActions = doneFieldActions { placeOrder() },
                    )
                    Spacer(Modifier.height(12.dp))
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
                    )
                }
            }
        }

        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            elevation = CardDefaults.cardElevation(defaultElevation = 2.dp),
            shape = RoundedCornerShape(20.dp),
        ) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Order summary", style = MaterialTheme.typography.titleMedium)
                state.cart.forEach { line ->
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("${line.product.name} (${line.option.label}) × ${line.qty}",
                            modifier = Modifier.weight(1f))
                        Text(formatRs(line.lineTotal))
                    }
                }
                Spacer(Modifier.height(6.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Total", fontWeight = FontWeight.Bold)
                    Text(formatRs(state.cartTotal), fontWeight = FontWeight.Bold, color = CityGreen)
                }
                Text("Final total and any delivery fee are confirmed by the pharmacy.",
                    fontSize = 12.sp, color = CityMuted)
            }
        }

        (formError ?: state.submitError)?.let {
            Surface(color = CityErrorSoft, shape = RoundedCornerShape(14.dp)) {
                Text(it, color = CityErrorText, modifier = Modifier.padding(12.dp))
            }
        }

        Button(
            onClick = { placeOrder() },
            enabled = !state.submitting && state.cart.isNotEmpty()
                && state.catalogue.profile.orderingEnabled,
            modifier = Modifier.fillMaxWidth().height(52.dp),
            colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
            shape = RoundedCornerShape(16.dp),
        ) {
            if (state.submitting) {
                CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
                Spacer(Modifier.width(10.dp))
                Text("Sending order…")
            } else {
                Text(
                    if (state.catalogue.profile.orderingEnabled) "PLACE ORDER"
                    else "ORDERING PAUSED"
                )
            }
        }
        // Scroll room so the last field can rise above the keyboard.
        Spacer(Modifier.height(48.dp))
    }
}

// ------------------------------------------------------------------ status

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun StatusScreen(state: UiState, viewModel: AppViewModel) {
    val status = state.orderStatus
    if (state.lastOrderKey == null || status == null) {
        Centered {
            EmptyStateCard(
                title = "No order yet",
                body = "When you place an order, its live status and pharmacy updates will appear here.",
                action = "Browse medicines",
                onAction = { viewModel.go(Screen.PRODUCTS) },
            )
        }
        return
    }
    // Pull down to refresh; the live listener also updates this
    // screen automatically when the pharmacy changes the stage.
    PullToRefreshBox(
        isRefreshing = state.orderRefreshing,
        onRefresh = { viewModel.refreshOrderStatus() },
        modifier = Modifier.fillMaxSize(),
    ) {
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(CityDimens.screenPadding),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("Order tracking", style = MaterialTheme.typography.headlineSmall)
        Text(
            "Pull down to refresh — updates also arrive automatically.",
            color = CityMuted,
            style = MaterialTheme.typography.bodySmall,
        )
        state.orderRefreshError?.let { error ->
            Text(error, color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodyMedium)
        }
        Card(
            colors = CardDefaults.cardColors(containerColor = CityGreen),
            elevation = CardDefaults.cardElevation(defaultElevation = 4.dp),
            shape = RoundedCornerShape(24.dp),
        ) {
            Column(
                Modifier.padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Surface(color = Color.White.copy(alpha = 0.16f), shape = RoundedCornerShape(50)) {
                    Row(
                        Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Filled.CheckCircle, null, tint = Color.White, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Live pharmacy update", color = Color.White, style = MaterialTheme.typography.labelMedium)
                    }
                }
                Text(
                    status.friendlyStatus,
                    color = Color.White,
                    style = MaterialTheme.typography.headlineSmall,
                )
                if (status.reference.isNotBlank()) {
                    Text(
                        "Order no: ${status.reference}",
                        color = CityGoldSoft,
                        fontWeight = FontWeight.Bold,
                    )
                }
                if (status.invoiceNumber.isNotBlank()) {
                    Text(
                        "Invoice no: ${status.invoiceNumber}",
                        color = Color.White.copy(alpha = 0.9f),
                    )
                }
                if (status.message.isNotBlank()) {
                    Text(status.message, color = Color.White.copy(alpha = 0.9f))
                }
            }
        }
        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            elevation = CardDefaults.cardElevation(defaultElevation = 2.dp),
            shape = RoundedCornerShape(20.dp),
        ) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Order stages", style = MaterialTheme.typography.titleMedium)
                if (status.isCancelledOrRejected) {
                    Text(
                        status.friendlyStatus,
                        color = MaterialTheme.colorScheme.error,
                        fontWeight = FontWeight.Bold,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                } else {
                    status.timelineLabels.forEachIndexed { index, label ->
                        val done = index < status.timelineStep
                        val current = index == status.timelineStep
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Surface(
                                color = when {
                                    done || current -> CityGreen
                                    else -> CityGreenSoft
                                },
                                shape = RoundedCornerShape(50),
                            ) {
                                if (done) {
                                    Icon(
                                        Icons.Filled.CheckCircle, null,
                                        tint = Color.White,
                                        modifier = Modifier.padding(6.dp).size(18.dp),
                                    )
                                } else {
                                    Text(
                                        "${index + 1}",
                                        color = if (current) Color.White else CityGreenDark,
                                        fontWeight = FontWeight.Bold,
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                    )
                                }
                            }
                            Spacer(Modifier.width(10.dp))
                            Text(
                                label,
                                style = MaterialTheme.typography.bodyMedium,
                                fontWeight = if (current) FontWeight.Bold else FontWeight.Normal,
                                color = if (done || current) {
                                    MaterialTheme.colorScheme.onSurface
                                } else {
                                    CityMuted
                                },
                            )
                        }
                    }
                }
                status.confirmedTotal?.let {
                    Text("Confirmed total: ${formatRs(it)}", fontWeight = FontWeight.Bold, color = CityGreen)
                }
                status.deliveryFee?.let {
                    Text("Delivery fee: ${formatRs(it)}")
                }
                Text(
                    "Keep your phone reachable so the pharmacy can confirm.",
                    color = CityMuted,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }
        Button(
            onClick = { viewModel.go(Screen.PRODUCTS) },
            modifier = Modifier.fillMaxWidth().height(52.dp),
            colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
            shape = RoundedCornerShape(16.dp),
        ) { Text("ORDER MORE MEDICINES", fontWeight = FontWeight.Bold) }
    }
    }
}

@Composable
private fun AccountScreen(
    state: UiState,
    viewModel: AppViewModel,
    updateController: UpdateController,
) {
    // USER tab as guest: login prompt, never a dead end. Browsing and
    // cart stay open; account actions ask for the verified login.
    if (!state.isRegistered) {
        Column(
            Modifier.fillMaxSize().verticalScroll(rememberScrollState())
                .padding(CityDimens.screenPadding),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text("My account", style = MaterialTheme.typography.headlineSmall, color = CityHeading)
            Card(
                colors = CardDefaults.cardColors(containerColor = CityGreen),
                elevation = CardDefaults.cardElevation(defaultElevation = 4.dp),
                shape = RoundedCornerShape(16.dp),
            ) {
                Column(Modifier.padding(20.dp)) {
                    Surface(color = CityGoldSoft, shape = RoundedCornerShape(50)) {
                        Icon(
                            Icons.Filled.Person,
                            contentDescription = null,
                            tint = CityGold,
                            modifier = Modifier.padding(14.dp).size(28.dp),
                        )
                    }
                    Spacer(Modifier.height(14.dp))
                    Text(
                        "You are browsing as a guest",
                        color = Color.White,
                        style = MaterialTheme.typography.titleLarge,
                    )
                    Spacer(Modifier.height(6.dp))
                    Text(
                        "Login with your mobile number (verified on WhatsApp) " +
                            "to place orders, upload a prescription for " +
                            "controlled medicines, and track your order.",
                        color = Color.White.copy(alpha = 0.9f),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                    state.authNotice?.let {
                        Spacer(Modifier.height(10.dp))
                        Text(it, color = CityGoldSoft, fontWeight = FontWeight.Bold)
                    }
                }
            }
            PrimaryButton(
                "Login / Register",
                onClick = { viewModel.requestAuth(Screen.ACCOUNT) },
            )
            SecondaryButton(
                "Browse medicines",
                onClick = { viewModel.openCategory("All") },
            )
            SecondaryButton(
                "Our shop",
                onClick = { viewModel.openInfo(InfoPage.OUR_SHOP) },
            )
            Card(
                colors = CardDefaults.cardColors(containerColor = Color.White),
                elevation = CardDefaults.cardElevation(defaultElevation = 2.dp),
                shape = RoundedCornerShape(16.dp),
            ) {
                Column(Modifier.padding(16.dp)) {
                    Text("App", style = MaterialTheme.typography.titleMedium)
                    Spacer(Modifier.height(8.dp))
                    AccountDetailRow(
                        "Version",
                        updateController.currentVersionName.ifBlank { "—" },
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedButton(
                        onClick = { updateController.manualCheck() },
                        enabled = !updateController.isChecking,
                        modifier = Modifier.fillMaxWidth().height(52.dp),
                        shape = RoundedCornerShape(14.dp),
                    ) {
                        Text(
                            if (updateController.isChecking) "CHECKING…"
                            else "CHECK FOR UPDATES",
                            fontWeight = FontWeight.Bold,
                        )
                    }
                }
            }
        }
        return
    }
    val account = state.account
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(CityDimens.screenPadding),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("My account", style = MaterialTheme.typography.headlineSmall)
        Card(
            colors = CardDefaults.cardColors(containerColor = CityGreen),
            elevation = CardDefaults.cardElevation(defaultElevation = 4.dp),
            shape = RoundedCornerShape(24.dp),
        ) {
            Row(
                Modifier.padding(20.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(color = CityGoldSoft, shape = RoundedCornerShape(50)) {
                    Text(
                        account?.name?.trim()?.firstOrNull()?.uppercase() ?: "C",
                        color = CityGold,
                        fontWeight = FontWeight.ExtraBold,
                        fontSize = 24.sp,
                        modifier = Modifier.padding(horizontal = 18.dp, vertical = 12.dp),
                    )
                }
                Spacer(Modifier.width(14.dp))
                Column(Modifier.weight(1f)) {
                    Text(
                        account?.name?.ifBlank { "City Pharmacy customer" }
                            ?: "City Pharmacy customer",
                        color = Color.White,
                        style = MaterialTheme.typography.titleLarge,
                    )
                    Text(
                        account?.phoneE164 ?: "",
                        color = Color.White.copy(alpha = 0.88f),
                    )
                    Spacer(Modifier.height(8.dp))
                    Surface(
                        color = if (account?.phoneVerified == true) CityGoldSoft else CityErrorSoft,
                        shape = RoundedCornerShape(50),
                    ) {
                        Row(
                            Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                Icons.Filled.VerifiedUser,
                                contentDescription = null,
                                tint = if (account?.phoneVerified == true) CityGold else CityErrorText,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(Modifier.width(5.dp))
                            Text(
                                if (account?.phoneVerified == true) "VERIFIED" else "NOT VERIFIED",
                                color = if (account?.phoneVerified == true) CityGold else CityErrorText,
                                style = MaterialTheme.typography.labelMedium,
                            )
                        }
                    }
                }
            }
        }
        // Profile tiles (DVAGO pattern): orders / deals / shop / feedback.
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            AccountTile("My order", Icons.Filled.ReceiptLong, Modifier.weight(1f)) {
                viewModel.go(Screen.STATUS)
            }
            AccountTile("Deals", Icons.Filled.LocalOffer, Modifier.weight(1f)) {
                viewModel.go(Screen.DEALS)
            }
            AccountTile("Our Shop", Icons.Filled.Storefront, Modifier.weight(1f)) {
                viewModel.openInfo(InfoPage.OUR_SHOP)
            }
            AccountTile("Feedback", Icons.Filled.Chat, Modifier.weight(1f)) {
                viewModel.openInfo(InfoPage.FEEDBACK)
            }
        }
        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            elevation = CardDefaults.cardElevation(defaultElevation = 2.dp),
            shape = RoundedCornerShape(16.dp),
        ) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Account details", style = MaterialTheme.typography.titleMedium)
                AccountDetailRow("Mobile", account?.phoneE164 ?: "—")
                AccountDetailRow(
                    "Email",
                    account?.email?.ifBlank { "Not added" } ?: "Not added",
                )
                AccountDetailRow(
                    "Verification",
                    if (account?.phoneVerified == true) "WhatsApp verified" else "Not verified",
                )
            }
        }
        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            elevation = CardDefaults.cardElevation(defaultElevation = 2.dp),
            shape = RoundedCornerShape(20.dp),
        ) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("App", style = MaterialTheme.typography.titleMedium)
                AccountDetailRow(
                    "Version",
                    updateController.currentVersionName.ifBlank { "—" },
                )
                OutlinedButton(
                    onClick = { updateController.manualCheck() },
                    enabled = !updateController.isChecking,
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                    shape = RoundedCornerShape(16.dp),
                ) {
                    Text(
                        if (updateController.isChecking) "Checking…"
                        else "Check for updates"
                    )
                }
            }
        }
        PrimaryButton("Logout", onClick = { viewModel.logout() })
    }
}

@Composable
private fun AccountTile(
    label: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    Surface(
        color = Color.White,
        shape = RoundedCornerShape(16.dp),
        border = androidx.compose.foundation.BorderStroke(1.dp, CityBorder),
        modifier = modifier.clickable { onClick() },
    ) {
        Column(
            Modifier.padding(vertical = 14.dp, horizontal = 4.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            Icon(icon, contentDescription = null, tint = CityGreen, modifier = Modifier.size(24.dp))
            Spacer(Modifier.height(6.dp))
            Text(
                label,
                style = MaterialTheme.typography.labelMedium,
                color = CityHeading,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun AccountDetailRow(label: String, value: String) {
    Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = CityMuted)
        Spacer(Modifier.width(16.dp))
        Text(value, fontWeight = FontWeight.Bold)
    }
}

@Composable
fun Centered(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize().padding(CityDimens.gapXl), contentAlignment = Alignment.Center) { content() }
}
