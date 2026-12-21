package com.citypharmacy.customer.ui

import androidx.activity.compose.BackHandler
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
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.History
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Place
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
import androidx.compose.runtime.saveable.rememberSaveable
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
import coil.compose.SubcomposeAsyncImage
import com.citypharmacy.customer.model.BundleDiscount
import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.DealText
import com.citypharmacy.customer.model.DealsEngine
import com.citypharmacy.customer.model.FreeDealLine
import com.citypharmacy.customer.model.MrpText
import com.citypharmacy.customer.model.CustomerDetails
import com.citypharmacy.customer.model.Fulfilment
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.PullRefreshLogic
import com.citypharmacy.customer.model.QuantitySelection
import com.citypharmacy.customer.model.SellOption
import com.citypharmacy.customer.model.InfoPage
import com.citypharmacy.customer.model.ShellLogic
import com.citypharmacy.customer.model.SortOption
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
    // System Back mirrors the on-screen back arrows (ShellLogic
    // .backTarget): drawer closes first, sub-screens go to their
    // parent, main tabs go HOME, and on HOME the handler is disabled
    // so Back keeps its system default (exit). Dialogs / bottom
    // sheets dismiss themselves on Back before this runs.
    val backTarget = ShellLogic.backTarget(
        screenName = state.screen.name,
        drawerOpen = drawerState.isOpen,
        detailReturnName = state.detailReturn.name,
        authReturnName = state.authReturn.name,
    )
    BackHandler(enabled = backTarget != null) {
        when (backTarget) {
            ShellLogic.BACK_CLOSE_DRAWER ->
                scope.launch { drawerState.close() }
            // Same exit-from-auth path as the auth screen's own arrow
            // (also clears any auth error), wherever it lands.
            else -> if (state.screen == Screen.AUTH) {
                viewModel.browseAsGuest()
            } else {
                backTarget?.let { viewModel.go(Screen.valueOf(it)) }
            }
        }
    }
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
                            onDeliverTo = { viewModel.go(Screen.ADDRESSES) },
                            onFavourites = { viewModel.go(Screen.FAVOURITES) },
                        )
                    Screen.AUTH -> Unit // auth screen carries its own back + title
                    else -> CitySubHeader(
                        title = when (state.screen) {
                            Screen.PRODUCTS ->
                                if (state.category == "All") "Medicines" else state.category
                            Screen.PRODUCT_DETAIL ->
                                state.selectedProduct?.name ?: "Medicine"
                            Screen.CART -> "Your cart"
                            Screen.CHECKOUT -> "Checkout"
                            Screen.STATUS -> "My order"
                            Screen.ORDERS -> "My orders"
                            Screen.ADDRESSES -> "Saved addresses"
                            Screen.INFO -> state.infoPage.title
                            Screen.FAVOURITES -> "Favourites"
                            else -> state.catalogue.profile.name
                        },
                        onBack = {
                            viewModel.go(
                                when (state.screen) {
                                    Screen.CHECKOUT -> Screen.CART
                                    Screen.PRODUCT_DETAIL -> state.detailReturn
                                    Screen.CART, Screen.PRODUCTS,
                                    Screen.INFO, Screen.FAVOURITES,
                                    Screen.ADDRESSES -> Screen.HOME
                                    Screen.STATUS -> Screen.ORDERS
                                    Screen.ORDERS -> Screen.ACCOUNT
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
                    // Pull-to-refresh on every main screen (Malik,
                    // 2026-12-19): pulling down reloads the screen's
                    // live data from the server — catalogue, deals,
                    // shop settings, order status, account — like a
                    // normal app, no close/restart needed. The plan
                    // per screen lives in PullRefreshLogic; AUTH is
                    // excluded (login/OTP form, nothing to reload).
                    // The screen is never recreated by a refresh, so
                    // scroll, search query, cart and form fields
                    // survive it.
                    val screenContent: @Composable () -> Unit = {
                        when (state.screen) {
                            Screen.HOME -> HomeScreen(state, viewModel)
                            Screen.DEALS -> DealsScreen(state, viewModel)
                            Screen.PRODUCTS -> ProductsScreen(state, viewModel)
                            Screen.PRODUCT_DETAIL -> ProductDetailScreen(state, viewModel)
                            Screen.CART -> CartScreen(state, viewModel)
                            Screen.CHECKOUT -> CheckoutScreen(state, viewModel)
                            Screen.PRESCRIPTION -> PrescriptionTabScreen(state, viewModel)
                            Screen.STATUS -> StatusScreen(state, viewModel)
                            Screen.ORDERS -> OrdersScreen(state, viewModel)
                            Screen.ADDRESSES -> AddressesScreen(state, viewModel)
                            Screen.ACCOUNT -> AccountScreen(state, viewModel, updateController)
                            Screen.INFO -> InfoScreen(state, viewModel)
                            Screen.FAVOURITES -> FavouritesScreen(viewModel)
                            Screen.AUTH -> AuthGate(state, viewModel)
                        }
                    }
                    if (PullRefreshLogic.isRefreshable(state.screen.name)) {
                        CityPullToRefresh(
                            isRefreshing = state.refreshing,
                            onRefresh = viewModel::refreshCurrentScreen,
                        ) {
                            Box(Modifier.fillMaxSize()) {
                                screenContent()
                                state.refreshError?.let { error ->
                                    Box(Modifier.align(Alignment.TopCenter)) {
                                        RefreshErrorBanner(
                                            error,
                                            viewModel::clearRefreshError,
                                        )
                                    }
                                }
                            }
                        }
                    } else {
                        screenContent()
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
            Text(
                if (state.category == "All") "What do you need today?"
                else state.category,
                style = MaterialTheme.typography.headlineSmall,
            )
            Spacer(Modifier.height(4.dp))
            Text(
                "Search by medicine, generic or brand. Prices are per unit unless shown as a pack.",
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
                    placeholder = { Text("Search medicine, generic, brand…") },
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                    keyboardActions = searchFieldActions(
                        onSearch = { viewModel.submitSearch() },
                    ),
                    leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null, tint = CityGreen) },
                    trailingIcon = if (state.query.isNotEmpty()) {
                        {
                            IconButton(onClick = { viewModel.setQuery("") }) {
                                Icon(Icons.Filled.Close, contentDescription = "Clear search")
                            }
                        }
                    } else null,
                    singleLine = true,
                    shape = RoundedCornerShape(20.dp),
                )
            }
            // Live suggestions from the catalogue while typing.
            if (state.suggestions.isNotEmpty()) {
                Spacer(Modifier.height(8.dp))
                Surface(
                    color = Color.White,
                    shape = RoundedCornerShape(16.dp),
                    shadowElevation = 2.dp,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column {
                        state.suggestions.forEach { suggestion ->
                            Row(
                                Modifier.fillMaxWidth()
                                    .clickable {
                                        viewModel.submitSearch(suggestion.name)
                                        viewModel.openProduct(suggestion.id)
                                    }
                                    .padding(horizontal = 14.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                ProductImage(
                                    suggestion,
                                    modifier = Modifier.size(44.dp),
                                    cornerRadius = 12.dp,
                                    initialFontSize = 18.sp,
                                )
                                Spacer(Modifier.width(10.dp))
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        suggestion.name,
                                        fontWeight = FontWeight.Bold,
                                        maxLines = 1,
                                    )
                                    val sub = listOf(
                                        suggestion.formulation, suggestion.brand,
                                    ).filter { it.isNotBlank() }.joinToString(" · ")
                                    if (sub.isNotBlank()) {
                                        Text(
                                            sub, color = CityMuted,
                                            style = MaterialTheme.typography.bodySmall,
                                            maxLines = 1,
                                        )
                                    }
                                }
                                AvailabilityBadge(suggestion.available)
                            }
                        }
                    }
                }
            } else if (state.query.isBlank() && state.recentSearches.isNotEmpty()) {
                // Recent searches, persisted on device.
                Spacer(Modifier.height(10.dp))
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        "Recent searches",
                        style = MaterialTheme.typography.titleSmall,
                    )
                    TextButton(onClick = viewModel::clearRecentSearches) {
                        Text("Clear")
                    }
                }
                Row(
                    Modifier.horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    state.recentSearches.forEach { recent ->
                        FilterChip(
                            selected = false,
                            onClick = { viewModel.submitSearch(recent) },
                            label = { Text(recent) },
                            leadingIcon = {
                                Icon(
                                    Icons.Filled.History,
                                    contentDescription = null,
                                    modifier = Modifier.size(16.dp),
                                )
                            },
                            shape = RoundedCornerShape(50),
                        )
                    }
                }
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
        if (state.brands.size > 1) {
            Row(
                Modifier.horizontalScroll(rememberScrollState())
                    .padding(horizontal = CityDimens.screenPadding),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Brand", style = MaterialTheme.typography.titleSmall)
                FilterChip(
                    selected = state.brand == "All",
                    onClick = { viewModel.setBrand("All") },
                    label = { Text("All brands") },
                    shape = RoundedCornerShape(50),
                )
                state.brands.forEach { brand ->
                    FilterChip(
                        selected = state.brand == brand,
                        onClick = { viewModel.setBrand(brand) },
                        label = { Text(brand) },
                        shape = RoundedCornerShape(50),
                    )
                }
            }
            Spacer(Modifier.height(8.dp))
        }
        Row(
            Modifier.horizontalScroll(rememberScrollState())
                .padding(horizontal = CityDimens.screenPadding),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("Sort", style = MaterialTheme.typography.titleSmall)
            SortOption.entries.forEach { sort ->
                FilterChip(
                    selected = state.sort == sort,
                    onClick = { viewModel.setSort(sort) },
                    label = { Text(sort.label) },
                    shape = RoundedCornerShape(50),
                )
            }
        }
        Spacer(Modifier.height(8.dp))
        Text(
            "${state.visibleProducts.size} medicine" +
                if (state.visibleProducts.size == 1) "" else "s",
            color = CityMuted,
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.padding(horizontal = CityDimens.screenPadding),
        )
        Spacer(Modifier.height(8.dp))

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
                    action = if (state.query.isNotBlank() || state.brand != "All")
                        "Clear search & filters" else null,
                    onAction = {
                        viewModel.setQuery("")
                        viewModel.setBrand("All")
                    },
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
                        inCartKind = inCart?.option?.kind,
                        dealBadge = state.activeDeals
                            .firstOrNull { product.id in it.productIds }
                            ?.let { DealText.badge(it) },
                        onOpen = { viewModel.openProduct(product.id) }) {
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
                    MrpText.lines(product).forEach { line ->
                        Text(
                            line, color = CityGreenDark,
                            style = MaterialTheme.typography.bodySmall,
                            fontWeight = FontWeight.Bold,
                        )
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
    dealBadge: String? = null,
    onOpen: (() -> Unit)? = null,
    onAdd: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        elevation = CardDefaults.cardElevation(defaultElevation = 2.dp),
        shape = RoundedCornerShape(CityDimens.cardRadius),
        modifier = Modifier.fillMaxWidth()
            .then(if (onOpen != null) Modifier.clickable { onOpen() } else Modifier),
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
                        if (dealBadge != null) {
                            Surface(color = CityGold, shape = RoundedCornerShape(50)) {
                                Text(
                                    dealBadge,
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                    fontSize = 12.sp, color = Color.White,
                                    fontWeight = FontWeight.ExtraBold,
                                )
                            }
                        }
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
                    // MRP = our sale price; pack AND unit both listed,
                    // no strike-through, no invented discount.
                    val mrpLines = MrpText.lines(product)
                    if (mrpLines.isEmpty()) {
                        Text(
                            product.displayPrice?.let { formatRs(it) }
                                ?: "Price at counter",
                            fontWeight = FontWeight.ExtraBold,
                            color = CityGreen,
                            fontSize = 18.sp,
                        )
                    } else {
                        mrpLines.forEachIndexed { index, line ->
                            Text(
                                line,
                                fontWeight = if (index == 0) {
                                    FontWeight.ExtraBold
                                } else {
                                    FontWeight.Bold
                                },
                                color = if (index == 0) CityGreen else CityMuted,
                                fontSize = if (index == 0) 17.sp else 13.sp,
                            )
                        }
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

/**
 * Product image everywhere (cards, search, category, related, cart,
 * checkout, deals, detail): the published image_url when there is
 * one, otherwise an honest name-initial placeholder — never a
 * guessed pack image. A broken/slow URL falls back to the same
 * placeholder instead of a blank box.
 */
@Composable
fun ProductImage(
    product: Product,
    modifier: Modifier = Modifier.size(CityDimens.productImage),
    cornerRadius: androidx.compose.ui.unit.Dp = 18.dp,
    initialFontSize: androidx.compose.ui.unit.TextUnit = 30.sp,
) {
    ProductImage(
        name = product.name,
        imageUrl = product.imageUrl,
        modifier = modifier,
        cornerRadius = cornerRadius,
        initialFontSize = initialFontSize,
    )
}

@Composable
fun ProductImage(
    name: String,
    imageUrl: String,
    modifier: Modifier = Modifier.size(CityDimens.productImage),
    cornerRadius: androidx.compose.ui.unit.Dp = 18.dp,
    initialFontSize: androidx.compose.ui.unit.TextUnit = 30.sp,
) {
    Box(
        modifier.clip(RoundedCornerShape(cornerRadius)).background(CityGreenSoft),
        contentAlignment = Alignment.Center,
    ) {
        if (imageUrl.isNotBlank()) {
            SubcomposeAsyncImage(
                model = imageUrl,
                contentDescription = name,
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop,
                loading = { ProductImagePlaceholder(name, initialFontSize) },
                error = { ProductImagePlaceholder(name, initialFontSize) },
            )
        } else {
            ProductImagePlaceholder(name, initialFontSize)
        }
    }
}

@Composable
private fun ProductImagePlaceholder(
    name: String,
    initialFontSize: androidx.compose.ui.unit.TextUnit,
) {
    Text(
        name.trim().firstOrNull()?.uppercase() ?: "?",
        fontSize = initialFontSize,
        fontWeight = FontWeight.ExtraBold,
        color = CityGreen,
    )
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
            item { NoticeCard(state, viewModel) }
            item { DeliveryProgressCard(state, viewModel) }
            item { PrescriptionWarningCard(state) }
            items(state.cart, key = { it.key }) { line ->
                CartLineCard(line) { qty -> viewModel.setQty(line, qty) }
            }
            // Free items earned by deals — display only, Rs 0, never
            // sent as paid lines (the server applies the deal).
            items(
                state.pricing.freeLines,
                key = { "free:${it.deal.id}:${it.productId}:${it.kind}" },
            ) { free -> FreeDealLineCard(free) }
            items(
                state.pricing.bundleDiscounts,
                key = { "bundle:${it.deal.id}" },
            ) { discount -> BundleDiscountCard(discount) }
            // "Add 1 more…" hints for deals the cart is close to.
            val hints = state.activeDeals.mapNotNull { deal ->
                val progress = DealsEngine.progress(
                    deal, state.cart, System.currentTimeMillis(),
                )
                if (progress.earned) {
                    null
                } else {
                    DealText.progressHint(progress, state.catalogue.productsById)
                        .takeIf { it.isNotBlank() }
                        ?.let { deal.id to it }
                }
            }
            items(hints, key = { "hint:${it.first}" }) { (_, hint) ->
                Surface(color = CityGoldSoft, shape = RoundedCornerShape(14.dp)) {
                    Row(
                        Modifier.padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            Icons.Filled.LocalOffer,
                            contentDescription = null,
                            tint = CityGold,
                            modifier = Modifier.size(18.dp),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            hint, color = CityGold,
                            fontWeight = FontWeight.Bold,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }
        }
        Surface(
            color = CityGreen,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
            shadowElevation = 10.dp,
        ) {
            Column(Modifier.padding(18.dp)) {
                if (state.pricing.hasDeals) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("Subtotal", fontSize = 14.sp, color = Color.White.copy(alpha = 0.9f))
                        Text(formatRs(state.pricing.subtotal), fontSize = 14.sp, color = Color.White)
                    }
                    if (state.pricing.discountTotal > 0) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Bundle discount", fontSize = 14.sp, color = Color.White.copy(alpha = 0.9f))
                            Text("- ${formatRs(state.pricing.discountTotal)}", fontSize = 14.sp, color = Color.White)
                        }
                    }
                    if (state.pricing.freeValue > 0) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("Free items value", fontSize = 14.sp, color = Color.White.copy(alpha = 0.9f))
                            Text(formatRs(state.pricing.freeValue), fontSize = 14.sp, color = Color.White)
                        }
                    }
                    Spacer(Modifier.height(4.dp))
                }
                val quote = state.deliveryQuote
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(
                        if (state.fulfilment == Fulfilment.PICKUP) {
                            "Pickup"
                        } else {
                            "Delivery fee"
                        },
                        fontSize = 14.sp, color = Color.White.copy(alpha = 0.9f),
                    )
                    Text(
                        when {
                            quote.fee == null -> "Confirmed by pharmacy"
                            quote.fee <= 0.0 -> "FREE"
                            else -> formatRs(quote.fee)
                        },
                        fontSize = 14.sp, color = Color.White,
                        fontWeight = FontWeight.Bold,
                    )
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(
                        if (quote.fee != null) "Total" else "Medicines total",
                        fontWeight = FontWeight.Bold, fontSize = 17.sp, color = Color.White,
                    )
                    Text(
                        formatRs(state.cartTotal + (quote.fee ?: 0.0)),
                        fontWeight = FontWeight.ExtraBold,
                        fontSize = 20.sp, color = Color.White,
                    )
                }
                if (!quote.meetsMinimum) {
                    Text(
                        quote.minimumLabel ?: "",
                        fontSize = 12.sp, color = CityGoldSoft,
                        fontWeight = FontWeight.Bold,
                    )
                }
                if (state.pricing.totalSaving > 0) {
                    Text(
                        "You save ${formatRs(state.pricing.totalSaving)} with deals.",
                        fontSize = 12.sp, color = Color.White.copy(alpha = 0.9f),
                        fontWeight = FontWeight.Bold,
                    )
                }
                Text(
                    if (state.deliveryQuote.fee == null) {
                        "Delivery fee is confirmed by the pharmacy before packing."
                    } else {
                        "Final total is confirmed by the pharmacy."
                    },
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
                MrpText.lineForKind(line.product, line.option.kind)?.let { mrp ->
                    Text(mrp, fontSize = 12.sp, color = CityMuted)
                }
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

/** A free item earned by a deal: Rs 0, clearly labelled FREE. */
@Composable
private fun FreeDealLineCard(free: FreeDealLine) {
    Card(
        colors = CardDefaults.cardColors(containerColor = CityMint),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
        shape = RoundedCornerShape(CityDimens.cardRadius),
    ) {
        Row(Modifier.padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
            if (free.product != null) {
                ProductImage(free.product)
            } else {
                ProductImage(name = free.name, imageUrl = free.imageUrl)
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Surface(color = CityGold, shape = RoundedCornerShape(50)) {
                        Text(
                            "FREE",
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                            fontSize = 12.sp, color = Color.White,
                            fontWeight = FontWeight.ExtraBold,
                        )
                    }
                    Spacer(Modifier.width(8.dp))
                    Text(free.name, fontWeight = FontWeight.Bold)
                }
                Text(
                    "${free.deal.title} · ${free.qty} × ${free.kind} free",
                    fontSize = 13.sp, color = CityMuted,
                )
                if (free.value > 0) {
                    Text(
                        "Worth ${formatRs(free.value)}",
                        fontSize = 12.sp, color = CityMuted,
                    )
                }
            }
            Text("Rs 0", fontWeight = FontWeight.ExtraBold, color = CityGreen)
        }
    }
}

@Composable
private fun BundleDiscountCard(discount: BundleDiscount) {
    Surface(color = CityGoldSoft, shape = RoundedCornerShape(14.dp)) {
        Row(
            Modifier.fillMaxWidth().padding(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    Icons.Filled.LocalOffer,
                    contentDescription = null,
                    tint = CityGold,
                    modifier = Modifier.size(18.dp),
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    "${discount.deal.title} · " +
                        "${DealText.trimNumber(discount.percent)}% off" +
                        if (discount.sets > 1) " × ${discount.sets} bundles" else "",
                    color = CityGold,
                    fontWeight = FontWeight.Bold,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            Text(
                "- ${formatRs(discount.amount)}",
                color = CityGold, fontWeight = FontWeight.ExtraBold,
            )
        }
    }
}

// ---------------------------------------------------------------- checkout

@Composable
@OptIn(ExperimentalLayoutApi::class)
private fun CheckoutScreen(state: UiState, viewModel: AppViewModel) {
    val profile = state.catalogue.profile
    val defaultAddress = state.defaultAddress
    // rememberSaveable (explicit keys): typed checkout details survive
    // rotation and process death instead of resetting to the account /
    // default-address prefill. Nothing secret is typed here.
    var name by rememberSaveable(key = "checkout_name") {
        mutableStateOf(state.account?.name ?: "")
    }
    var phone by rememberSaveable(key = "checkout_phone") {
        mutableStateOf(state.account?.phoneE164 ?: "")
    }
    var address by rememberSaveable(key = "checkout_address") {
        mutableStateOf(defaultAddress?.address ?: "")
    }
    var area by rememberSaveable(key = "checkout_area") {
        mutableStateOf(defaultAddress?.area ?: "")
    }
    var addressLabel by rememberSaveable(key = "checkout_address_label") {
        mutableStateOf(defaultAddress?.label ?: "Home")
    }
    var latitude by rememberSaveable(key = "checkout_latitude") {
        mutableStateOf(defaultAddress?.latitude)
    }
    var longitude by rememberSaveable(key = "checkout_longitude") {
        mutableStateOf(defaultAddress?.longitude)
    }
    var selectedAddressId by rememberSaveable(key = "checkout_address_id") {
        mutableStateOf(defaultAddress?.id)
    }
    var doctorName by rememberSaveable(key = "checkout_doctor") {
        mutableStateOf(state.savedDoctorName)
    }
    var patientName by rememberSaveable(key = "checkout_patient") {
        mutableStateOf(state.savedPatientName.ifBlank { state.account?.name ?: "" })
    }
    var orderNote by rememberSaveable(key = "checkout_note") { mutableStateOf("") }
    var couponCode by rememberSaveable(key = "checkout_coupon") { mutableStateOf("") }
    var showMap by remember { mutableStateOf(false) }
    var addingAddress by remember { mutableStateOf(false) }
    var formError by remember { mutableStateOf<String?>(null) }

    // Remembered delivery/pickup choice, honouring what the shop enabled.
    val fulfilment = when {
        state.fulfilment == Fulfilment.DELIVERY && !profile.deliveryEnabled &&
            profile.pickupEnabled -> Fulfilment.PICKUP
        state.fulfilment == Fulfilment.PICKUP && !profile.pickupEnabled &&
            profile.deliveryEnabled -> Fulfilment.DELIVERY
        else -> state.fulfilment
    }
    val quote = com.citypharmacy.customer.model.DeliveryPricing.quote(
        state.cartTotal, fulfilment, profile,
    )
    val cleanCoupon = com.citypharmacy.customer.model.Coupon.normalize(couponCode)

    fun applyAddress(saved: com.citypharmacy.customer.model.SavedAddress) {
        selectedAddressId = saved.id
        addressLabel = saved.label
        address = saved.address
        area = saved.area
        latitude = saved.latitude
        longitude = saved.longitude
    }

    val placeOrder = {
        formError = when {
            !profile.orderingEnabled ->
                "Online ordering is paused by the pharmacy right now. Please call the pharmacy to place your order."
            name.isBlank() -> "Please enter your name."
            phone.trim().length < 10 -> "Please enter a valid mobile number."
            fulfilment == Fulfilment.DELIVERY && address.isBlank() ->
                "Please enter your delivery address."
            !quote.meetsMinimum -> quote.minimumLabel
            cleanCoupon == null ->
                "That coupon code has characters we cannot send. Please check it."
            state.requiresPrescription && doctorName.isBlank() ->
                "Please enter the doctor name on the prescription."
            state.requiresPrescription && patientName.isBlank() ->
                "Please enter the patient name on the prescription."
            state.requiresPrescription && state.uploadedPrescriptionFiles.isEmpty() ->
                "Please attach a photo or PDF of your prescription for the controlled medicine in your order."
            state.requiresPrescription && state.hasUnfinishedPrescriptionUploads ->
                "Please wait for the prescription upload to finish — or retry/remove any failed file."
            else -> null
        }
        if (formError == null) {
            viewModel.submitOrder(
                customer = CustomerDetails(
                    name = name,
                    phone = phone,
                    address = address,
                    area = area,
                    addressLabel = if (fulfilment == Fulfilment.DELIVERY) {
                        addressLabel.trim()
                    } else {
                        ""
                    },
                    latitude = if (fulfilment == Fulfilment.DELIVERY) latitude else null,
                    longitude = if (fulfilment == Fulfilment.DELIVERY) longitude else null,
                ),
                fulfilment = fulfilment,
                prescriptionDoctorName = doctorName,
                prescriptionPatientName = patientName,
                orderNote = orderNote,
                couponCode = cleanCoupon ?: "",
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
        NoticeCard(state, viewModel)
        PrescriptionWarningCard(state)
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Fulfilment.entries.forEach { option ->
                val enabled = when (option) {
                    Fulfilment.DELIVERY -> profile.deliveryEnabled
                    Fulfilment.PICKUP -> profile.pickupEnabled
                }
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
                        .clickable(enabled = enabled) { viewModel.setFulfilment(option) },
                ) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Icon(
                            if (option == Fulfilment.DELIVERY) Icons.Filled.LocalShipping
                            else Icons.Filled.Storefront,
                            contentDescription = null,
                            tint = if (enabled) CityGreen else CityInactive,
                        )
                        Text(option.label, fontWeight = FontWeight.Bold)
                        Text(
                            when {
                                !enabled -> "Not available right now"
                                option == Fulfilment.DELIVERY -> "Pay cash on delivery"
                                else -> "Pay at the counter"
                            },
                            color = CityMuted,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }
        }
        DeliveryProgressCard(state.copy(fulfilment = fulfilment), viewModel, showToggle = false)

        OutlinedTextField(name, { name = it }, label = { Text("Your name *") },
            modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
            keyboardActions = nextFieldActions())
        OutlinedTextField(
            phone, { phone = it }, label = { Text("Mobile number (verified)") },
            supportingText = { Text("Orders are placed from your verified mobile number") },
            modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius), readOnly = true,
            keyboardOptions = KeyboardOptions(
                imeAction = ImeAction.Next,
                keyboardType = KeyboardType.Phone,
            ),
            keyboardActions = nextFieldActions(),
        )
        if (fulfilment == Fulfilment.DELIVERY) {
            if (state.savedAddresses.isNotEmpty()) {
                Text(
                    "Deliver to",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.ExtraBold,
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    state.savedAddresses.forEach { saved ->
                        FilterChip(
                            selected = selectedAddressId == saved.id,
                            onClick = { applyAddress(saved) },
                            label = {
                                Text(
                                    saved.label +
                                        if (saved.isDefault) " (default)" else ""
                                )
                            },
                        )
                    }
                    FilterChip(
                        selected = false,
                        onClick = { addingAddress = true },
                        label = { Text("+ Add address") },
                    )
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    addressLabel,
                    { addressLabel = it; selectedAddressId = null },
                    label = { Text("Label") },
                    placeholder = { Text("Home / Office") },
                    modifier = Modifier.weight(1f).keepVisibleOnFocus(),
                    singleLine = true,
                    shape = RoundedCornerShape(CityDimens.fieldRadius),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                    keyboardActions = nextFieldActions(),
                )
                OutlinedTextField(
                    area,
                    { area = it; selectedAddressId = null },
                    label = { Text("Area / mohalla") },
                    modifier = Modifier.weight(1f).keepVisibleOnFocus(),
                    singleLine = true,
                    shape = RoundedCornerShape(CityDimens.fieldRadius),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                    keyboardActions = nextFieldActions(),
                )
            }
            OutlinedTextField(
                address,
                { address = it; selectedAddressId = null },
                label = { Text("Delivery address *") },
                modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(),
                shape = RoundedCornerShape(CityDimens.fieldRadius),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                keyboardActions = nextFieldActions(),
            )
            OutlinedButton(
                onClick = { showMap = true },
                modifier = Modifier.fillMaxWidth().height(52.dp),
                shape = RoundedCornerShape(14.dp),
            ) {
                Icon(Icons.Filled.Place, null, tint = CityGold)
                Spacer(Modifier.width(8.dp))
                Text(
                    if (latitude != null && longitude != null) {
                        "Pin set (${com.citypharmacy.customer.model.AddressBook.pinLabel(latitude, longitude)}) — tap to adjust"
                    } else {
                        "Drop a map pin (helps the rider)"
                    },
                    color = CityGreen,
                    fontWeight = FontWeight.Bold,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.weight(1f)) {
                    SecondaryButton("Save this address", onClick = {
                        if (address.isBlank()) {
                            formError = "Enter the address first, then save it."
                        } else {
                            viewModel.saveAddress(
                                com.citypharmacy.customer.model.SavedAddress(
                                    id = selectedAddressId ?: "",
                                    label = addressLabel.ifBlank { "Home" },
                                    address = address.trim(),
                                    area = area.trim(),
                                    latitude = latitude,
                                    longitude = longitude,
                                    isDefault = state.savedAddresses.isEmpty() ||
                                        state.defaultAddress?.id == selectedAddressId,
                                )
                            )
                        }
                    })
                }
                Box(Modifier.weight(1f)) {
                    SecondaryButton("Manage addresses", onClick = {
                        viewModel.go(Screen.ADDRESSES)
                    })
                }
            }
        } else if (profile.address.isNotBlank()) {
            Surface(color = CityMint, shape = RoundedCornerShape(14.dp)) {
                Text(
                    "Pickup from: ${profile.address}" +
                        if (profile.hoursLabel.isNotBlank()) {
                            "\nShop hours: ${profile.hoursLabel}"
                        } else {
                            ""
                        },
                    modifier = Modifier.padding(14.dp),
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
        }

        OutlinedTextField(
            orderNote, { orderNote = it },
            label = { Text("Order note (optional)") },
            placeholder = { Text("e.g. Call before delivery, gate bell is broken") },
            modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(),
            shape = RoundedCornerShape(CityDimens.fieldRadius),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
            keyboardActions = nextFieldActions(),
        )

        // Coupon: codes are not published, so no fake preview discount.
        Card(
            colors = CardDefaults.cardColors(containerColor = Color.White),
            shape = RoundedCornerShape(16.dp),
            border = androidx.compose.foundation.BorderStroke(1.dp, CityBorder),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(Icons.Filled.LocalOffer, null, tint = CityGold)
                    Spacer(Modifier.width(8.dp))
                    Text(
                        "Coupon code",
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.ExtraBold,
                    )
                }
                OutlinedTextField(
                    couponCode,
                    { couponCode = it.uppercase() },
                    label = { Text("Coupon code (optional)") },
                    placeholder = { Text("e.g. CITY10") },
                    modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(),
                    singleLine = true,
                    shape = RoundedCornerShape(CityDimens.fieldRadius),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                    keyboardActions = nextFieldActions(),
                )
                if (couponCode.isNotBlank()) {
                    Text(
                        if (cleanCoupon == null) {
                            "That code has characters we cannot send — please check it."
                        } else {
                            "Code $cleanCoupon will be sent with your order. " +
                                com.citypharmacy.customer.model.Coupon.HONEST_NOTE
                        },
                        color = if (cleanCoupon == null) {
                            MaterialTheme.colorScheme.error
                        } else {
                            CityGold
                        },
                        fontWeight = FontWeight.Bold,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        }

        if (state.requiresPrescription) {
            Surface(color = CityGoldSoft, shape = RoundedCornerShape(20.dp)) {
                Column(Modifier.padding(14.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Filled.Warning, null, tint = CityGold)
                        Spacer(Modifier.width(8.dp))
                        Text("Prescription required", fontWeight = FontWeight.Bold, color = CityGold)
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(
                        "Your order contains a controlled (narcotic) medicine" +
                            if (!state.cartHasNarcotic) {
                                " as a free deal item"
                            } else {
                                ""
                            } +
                            ". It can only be supplied against a valid prescription. " +
                            "Attach a clear photo or PDF of the prescription, write " +
                            "the doctor name and patient name, and keep the original " +
                            "prescription ready — the pharmacist will view and verify " +
                            "it before supplying.",
                        fontSize = 13.sp,
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        doctorName, { doctorName = it },
                        label = { Text("Doctor name *") },
                        placeholder = { Text("e.g. Dr. Ahmed Khan") },
                        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(),
                        singleLine = true,
                        shape = RoundedCornerShape(CityDimens.fieldRadius),
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                        keyboardActions = nextFieldActions(),
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        patientName, { patientName = it },
                        label = { Text("Patient name *") },
                        placeholder = { Text("Name written on the prescription") },
                        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(),
                        singleLine = true,
                        shape = RoundedCornerShape(CityDimens.fieldRadius),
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
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        ProductImage(
                            line.product,
                            modifier = Modifier.size(40.dp),
                            cornerRadius = 10.dp,
                            initialFontSize = 16.sp,
                        )
                        Spacer(Modifier.width(10.dp))
                        Text("${line.product.name} (${line.option.label}) × ${line.qty}",
                            modifier = Modifier.weight(1f))
                        Text(formatRs(line.lineTotal))
                    }
                }
                state.pricing.freeLines.forEach { free ->
                    Row(
                        Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (free.product != null) {
                            ProductImage(
                                free.product,
                                modifier = Modifier.size(40.dp),
                                cornerRadius = 10.dp,
                                initialFontSize = 16.sp,
                            )
                        } else {
                            ProductImage(
                                name = free.name, imageUrl = free.imageUrl,
                                modifier = Modifier.size(40.dp),
                                cornerRadius = 10.dp,
                                initialFontSize = 16.sp,
                            )
                        }
                        Spacer(Modifier.width(10.dp))
                        Text(
                            "${free.name} × ${free.qty} — FREE (${free.deal.title})",
                            modifier = Modifier.weight(1f),
                            color = CityGreenDark,
                            fontWeight = FontWeight.Bold,
                        )
                        Text("Rs 0", fontWeight = FontWeight.Bold, color = CityGreen)
                    }
                }
                state.pricing.bundleDiscounts.forEach { discount ->
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(
                            "${discount.deal.title} bundle discount",
                            modifier = Modifier.weight(1f),
                            color = CityGold,
                            fontWeight = FontWeight.Bold,
                        )
                        Text(
                            "- ${formatRs(discount.amount)}",
                            color = CityGold, fontWeight = FontWeight.Bold,
                        )
                    }
                }
                if (state.pricing.hasDeals) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("Subtotal", color = CityMuted)
                        Text(formatRs(state.pricing.subtotal), color = CityMuted)
                    }
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Medicines total", color = CityMuted)
                    Text(formatRs(state.cartTotal), color = CityMuted)
                }
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(
                        if (fulfilment == Fulfilment.PICKUP) "Pickup" else "Delivery fee",
                        color = CityMuted,
                    )
                    Text(
                        when {
                            quote.fee == null -> "Confirmed by pharmacy"
                            quote.fee <= 0.0 -> "FREE"
                            else -> formatRs(quote.fee)
                        },
                        fontWeight = FontWeight.Bold,
                        color = if (quote.isFree) CityGreen else CityHeading,
                    )
                }
                if (!cleanCoupon.isNullOrBlank()) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text("Coupon $cleanCoupon", color = CityGold, fontWeight = FontWeight.Bold)
                        Text(
                            "Checked at confirmation",
                            color = CityGold,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                }
                Spacer(Modifier.height(6.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text(
                        if (quote.fee != null) "Total to pay" else "Total before delivery fee",
                        fontWeight = FontWeight.Bold,
                    )
                    Text(
                        formatRs(state.cartTotal + (quote.fee ?: 0.0)),
                        fontWeight = FontWeight.Bold, color = CityGreen,
                    )
                }
                Text(
                    "Final total" +
                        (if (quote.fee == null) ", delivery fee" else "") +
                        (if (!cleanCoupon.isNullOrBlank()) " and coupon discount" else "") +
                        " are confirmed by the pharmacy.",
                    fontSize = 12.sp, color = CityMuted,
                )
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
                && profile.orderingEnabled,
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
                    if (profile.orderingEnabled) "PLACE ORDER"
                    else "ORDERING PAUSED"
                )
            }
        }
        Spacer(Modifier.height(48.dp))
    }
    if (showMap) {
        MapPinPickerDialog(
            initialLatitude = latitude,
            initialLongitude = longitude,
            onDismiss = { showMap = false },
            onConfirm = { lat, lng ->
                latitude = lat
                longitude = lng
                selectedAddressId = null
                showMap = false
            },
        )
    }
    if (addingAddress) {
        AddressEditorDialog(
            initial = com.citypharmacy.customer.model.SavedAddress(
                id = "", label = "Home", address = "",
            ),
            onDismiss = { addingAddress = false },
            onSave = { saved ->
                viewModel.saveAddress(saved)
                // Fill the form from what was typed; the saved copy
                // (with its new id) appears in the chips above.
                addressLabel = saved.label
                address = saved.address
                area = saved.area
                latitude = saved.latitude
                longitude = saved.longitude
                selectedAddressId = null
                addingAddress = false
            },
        )
    }
}

// ------------------------------------------------------------------ status

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun StatusScreen(state: UiState, viewModel: AppViewModel) {
    RequestOrderNotificationPermission()
    var showRefill by remember { mutableStateOf(false) }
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
    // Pull-to-refresh is provided by the shell wrapper (App.kt
    // routing): a pull re-reads this order from the server and
    // re-attaches the live listener; the listener also updates this
    // screen automatically when the pharmacy changes the stage.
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
        // In-app stage-change banner (the local notification's twin).
        NoticeCard(state, viewModel)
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
                val placed = state.selectedOrder
                val fallbackTotal = placed?.medicinesTotal ?: 0.0
                if (status.invoiceTotal != null || status.confirmedTotal != null) {
                    Text(
                        (if (status.invoiceTotal != null) {
                            "Invoice total: "
                        } else {
                            "Confirmed total: "
                        }) + formatRs(status.displayTotal(fallbackTotal)),
                        fontWeight = FontWeight.Bold,
                        color = CityGreen,
                    )
                }
                status.effectiveDiscount?.let {
                    Text(
                        "Discount: - ${formatRs(it)}",
                        color = CityGold,
                        fontWeight = FontWeight.Bold,
                    )
                }
                status.deliveryFee?.let {
                    Text(
                        if (it <= 0) "Delivery fee: FREE"
                        else "Delivery fee: ${formatRs(it)}"
                    )
                }
                val coupon = status.couponCode.ifBlank { placed?.couponCode ?: "" }
                if (coupon.isNotBlank()) {
                    Text(
                        "Coupon $coupon" + when {
                            status.effectiveDiscount != null ->
                                " — discount applied (see invoice)"
                            else -> " — checked by the pharmacy at confirmation"
                        },
                        color = CityGold,
                        fontWeight = FontWeight.Bold,
                    )
                }
                if (status.invoiceItems.isEmpty() &&
                    placed != null && placed.lines.isNotEmpty()
                ) {
                    Spacer(Modifier.height(4.dp))
                    Text("Your medicines", fontWeight = FontWeight.Bold)
                    placed.lines.forEach { line ->
                        Row(Modifier.fillMaxWidth()) {
                            Text(
                                "${line.name} (${line.optionLabel}) × ${line.qty}",
                                modifier = Modifier.weight(1f),
                                style = MaterialTheme.typography.bodyMedium,
                            )
                            Text(formatRs(line.lineTotal))
                        }
                    }
                }
                InvoiceSection(
                    status = status,
                    fallbackTotal = fallbackTotal,
                    initiallyExpanded = true,
                )
                ReceivedConfirmation(
                    status = status,
                    marking = status.idempotencyKey in state.receivedMarkingKeys,
                    onMarkReceived = { viewModel.markOrderReceived(status) },
                )
                PrescriptionDetailsCard(status)
                PrescriptionRejectedCard(state, viewModel, status)
                Text(
                    "Keep your phone reachable so the pharmacy can confirm.",
                    color = CityMuted,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }
        GoogleReviewPromptCard(state, viewModel, status)
        state.selectedOrder?.let { placed ->
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.weight(1f)) {
                    PrimaryButton("Reorder", onClick = { viewModel.reorder(placed) })
                }
                Box(Modifier.weight(1f)) {
                    SecondaryButton("Refill reminder", onClick = { showRefill = true })
                }
            }
            if (showRefill) {
                RefillReminderDialog(
                    order = placed,
                    onDismiss = { showRefill = false },
                    onPick = { days ->
                        viewModel.setRefillReminder(placed, days)
                        showRefill = false
                    },
                )
            }
        }
        Button(
            onClick = { viewModel.go(Screen.ORDERS) },
            modifier = Modifier.fillMaxWidth().height(52.dp),
            colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
            shape = RoundedCornerShape(16.dp),
        ) { Text("MY ORDERS", fontWeight = FontWeight.Bold) }
        SecondaryButton("Order more medicines", onClick = {
            viewModel.go(Screen.PRODUCTS)
        })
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
            AccountTile("My orders", Icons.Filled.ReceiptLong, Modifier.weight(1f)) {
                viewModel.go(Screen.ORDERS)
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
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            AccountTile("Addresses", Icons.Filled.Place, Modifier.weight(1f)) {
                viewModel.go(Screen.ADDRESSES)
            }
            AccountTile("Prescription", Icons.Filled.Medication, Modifier.weight(1f)) {
                viewModel.go(Screen.PRESCRIPTION)
            }
            Spacer(Modifier.weight(2f))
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

/**
 * Centred empty/loading/error content. Scrollable on purpose: an
 * empty state ("No orders yet", "No deals right now") must still
 * accept the pull-to-refresh gesture, which needs a scrollable
 * child — the minimum height keeps the nested-scroll gesture
 * registering even when the card itself is short.
 */
@Composable
fun Centered(content: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier.fillMaxWidth().heightIn(min = 480.dp)
                .padding(CityDimens.gapXl),
            contentAlignment = Alignment.Center,
        ) { content() }
    }
}
