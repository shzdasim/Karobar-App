package com.citypharmacy.customer.ui

import androidx.compose.foundation.background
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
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
import androidx.compose.material3.AlertDialog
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
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.CustomerDetails
import com.citypharmacy.customer.model.Fulfilment
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.formatRs

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CityPharmacyApp(viewModel: AppViewModel, firebaseConfigured: Boolean) {
    val state by viewModel.state.collectAsState()

    if (!firebaseConfigured) {
        NotConfiguredScreen()
        return
    }

    // Register first, then login (Malik): no catalogue/cart until the
    // mobile number is WhatsApp-OTP-verified on a registered account.
    if (!state.authReady) {
        // Splash/loading: approved flat wordmark on cream.
        Column(
            Modifier.fillMaxSize().background(CityBackground).padding(32.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            CityPharmacyLogo(Modifier.fillMaxWidth(0.85f))
            Spacer(Modifier.height(28.dp))
            CircularProgressIndicator(color = CityGreen)
        }
        return
    }
    if (!state.isRegistered) {
        AuthGate(state, viewModel)
        return
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    // Approved flat wordmark. White header: the green
                    // "CITY" half would vanish on the deep-green bar.
                    Column {
                        CityPharmacyLogo(
                            Modifier.height(28.dp),
                            contentDescription = state.catalogue.profile.name,
                        )
                        Text(
                            "Order medicines",
                            fontSize = 11.sp,
                            color = Color.Gray,
                        )
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.White),
                navigationIcon = {
                    if (state.screen == Screen.CHECKOUT || state.screen == Screen.CART) {
                        IconButton(onClick = {
                            viewModel.go(
                                if (state.screen == Screen.CHECKOUT) Screen.CART else Screen.PRODUCTS
                            )
                        }) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = CityGreen)
                        }
                    }
                },
            )
        },
        bottomBar = {
            NavigationBar(containerColor = Color.White) {
                NavigationBarItem(
                    selected = state.screen == Screen.PRODUCTS,
                    onClick = { viewModel.go(Screen.PRODUCTS) },
                    icon = { Icon(Icons.Filled.Medication, contentDescription = null) },
                    label = { Text("Medicines") },
                )
                NavigationBarItem(
                    selected = state.screen == Screen.CART || state.screen == Screen.CHECKOUT,
                    onClick = { viewModel.go(Screen.CART) },
                    icon = {
                        BadgedBox(badge = {
                            if (state.cartCount > 0) Badge { Text("${state.cartCount}") }
                        }) { Icon(Icons.Filled.ShoppingCart, contentDescription = null) }
                    },
                    label = { Text("Cart") },
                )
                NavigationBarItem(
                    selected = state.screen == Screen.ACCOUNT,
                    onClick = { viewModel.go(Screen.ACCOUNT) },
                    icon = { Icon(Icons.Filled.Person, contentDescription = null) },
                    label = { Text("Account") },
                )
                NavigationBarItem(
                    selected = state.screen == Screen.STATUS,
                    onClick = { viewModel.go(Screen.STATUS) },
                    icon = { Icon(Icons.Filled.CheckCircle, contentDescription = null) },
                    label = { Text("My order") },
                )
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding)) {
            when (state.screen) {
                Screen.PRODUCTS -> ProductsScreen(state, viewModel)
                Screen.CART -> CartScreen(state, viewModel)
                Screen.CHECKOUT -> CheckoutScreen(state, viewModel)
                Screen.STATUS -> StatusScreen(state, viewModel)
                Screen.ACCOUNT -> AccountScreen(state, viewModel)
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
    var optionPickerFor by remember { mutableStateOf<Product?>(null) }

    Column(Modifier.fillMaxSize()) {
        OutlinedTextField(
            value = state.query,
            onValueChange = viewModel::setQuery,
            modifier = Modifier.fillMaxWidth().padding(12.dp),
            placeholder = { Text("Search medicine, brand…") },
            leadingIcon = { Icon(Icons.Filled.Search, contentDescription = null) },
            singleLine = true,
            shape = RoundedCornerShape(14.dp),
        )
        if (state.categories.size > 1) {
            Row(
                Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                state.categories.forEach { category ->
                    FilterChip(
                        selected = state.category == category,
                        onClick = { viewModel.setCategory(category) },
                        label = { Text(category) },
                    )
                }
            }
            Spacer(Modifier.height(8.dp))
        }

        when {
            state.loading -> Centered { CircularProgressIndicator(color = CityGreen) }
            state.error != null -> Centered {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(state.error.orEmpty(), modifier = Modifier.padding(24.dp))
                    Button(onClick = viewModel::loadCatalogue) { Text("Try again") }
                }
            }
            state.visibleProducts.isEmpty() -> Centered {
                Text(
                    if (state.catalogue.products.isEmpty())
                        "No medicines published yet. Please check again later."
                    else "No medicine matches your search.",
                    modifier = Modifier.padding(24.dp),
                )
            }
            else -> LazyColumn(
                contentPadding = PaddingValues(12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                items(state.visibleProducts, key = { it.id }) { product ->
                    ProductCard(product) {
                        when {
                            product.sellOptions.size == 1 ->
                                viewModel.addToCart(product, product.sellOptions.first())
                            product.sellOptions.size > 1 -> optionPickerFor = product
                        }
                    }
                }
            }
        }
    }

    optionPickerFor?.let { product ->
        AlertDialog(
            onDismissRequest = { optionPickerFor = null },
            title = { Text(product.name) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    product.sellOptions.forEach { option ->
                        OutlinedButton(
                            onClick = {
                                viewModel.addToCart(product, option)
                                optionPickerFor = null
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text(option.label)
                                Text(formatRs(option.price), fontWeight = FontWeight.Bold)
                            }
                        }
                    }
                }
            },
            confirmButton = {},
            dismissButton = {
                TextButton(onClick = { optionPickerFor = null }) { Text("Cancel") }
            },
        )
    }
}

@Composable
private fun ProductCard(product: Product, onAdd: () -> Unit) {
    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        elevation = CardDefaults.cardElevation(defaultElevation = 1.dp),
        shape = RoundedCornerShape(14.dp),
    ) {
        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            ProductImage(product)
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(product.name, fontWeight = FontWeight.Bold, fontSize = 16.sp)
                val sub = listOf(product.formulation, product.packLabel, product.brand)
                    .filter { it.isNotBlank() }.joinToString(" · ")
                if (sub.isNotBlank()) {
                    Text(sub, fontSize = 13.sp, color = Color.Gray)
                }
                Spacer(Modifier.height(6.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    AvailabilityBadge(product.available)
                    if (product.requiresPrescription) {
                        Spacer(Modifier.width(6.dp))
                        Surface(color = CityGoldSoft, shape = RoundedCornerShape(50)) {
                            Text(
                                "Prescription required",
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                                fontSize = 11.sp, color = CityGold, fontWeight = FontWeight.Bold,
                            )
                        }
                    }
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    product.displayPrice?.let { formatRs(it) } ?: "Price at counter",
                    fontWeight = FontWeight.Bold, color = CityGreen, fontSize = 16.sp,
                )
            }
            Button(
                onClick = onAdd,
                enabled = product.available && product.sellOptions.isNotEmpty(),
                colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
                shape = RoundedCornerShape(12.dp),
            ) { Text("Add") }
        }
    }
}

@Composable
private fun ProductImage(product: Product) {
    Box(
        Modifier.size(64.dp).clip(RoundedCornerShape(12.dp)).background(CityGreenSoft),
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
                fontSize = 26.sp, fontWeight = FontWeight.Bold, color = CityGreen,
            )
        }
    }
}

@Composable
private fun AvailabilityBadge(available: Boolean) {
    Surface(
        color = if (available) CityGreenSoft else Color(0xFFF3E2E2),
        shape = RoundedCornerShape(50),
    ) {
        Text(
            if (available) "Available" else "Not Available",
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
            fontSize = 11.sp,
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
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Icon(Icons.Filled.ShoppingCart, null, Modifier.size(48.dp), tint = CityGreen)
                Spacer(Modifier.height(12.dp))
                Text("Your cart is empty")
                Spacer(Modifier.height(12.dp))
                Button(onClick = { viewModel.go(Screen.PRODUCTS) }) { Text("Browse medicines") }
            }
        }
        return
    }
    Column(Modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.weight(1f),
            contentPadding = PaddingValues(12.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            items(state.cart, key = { it.key }) { line ->
                CartLineCard(line) { qty -> viewModel.setQty(line, qty) }
            }
        }
        Surface(color = Color.White, shadowElevation = 6.dp) {
            Column(Modifier.padding(16.dp)) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Total", fontWeight = FontWeight.Bold, fontSize = 17.sp)
                    Text(formatRs(state.cartTotal), fontWeight = FontWeight.Bold,
                        fontSize = 17.sp, color = CityGreen)
                }
                Text(
                    "Delivery fee (if any) is confirmed by the pharmacy.",
                    fontSize = 12.sp, color = Color.Gray,
                )
                Spacer(Modifier.height(10.dp))
                Button(
                    onClick = { viewModel.go(Screen.CHECKOUT) },
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
                    shape = RoundedCornerShape(14.dp),
                ) { Text("Checkout", fontSize = 16.sp) }
            }
        }
    }
}

@Composable
private fun CartLineCard(line: CartLine, onQty: (Int) -> Unit) {
    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(14.dp),
    ) {
        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
            ProductImage(line.product)
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(line.product.name, fontWeight = FontWeight.Bold)
                Text(
                    "${line.option.label} · ${formatRs(line.option.price)}",
                    fontSize = 13.sp, color = Color.Gray,
                )
                if (line.product.requiresPrescription) {
                    Text("Prescription required", fontSize = 12.sp,
                        color = CityGold, fontWeight = FontWeight.Bold)
                }
                Text(formatRs(line.lineTotal), fontWeight = FontWeight.Bold, color = CityGreen)
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { onQty(line.qty - 1) }) {
                    Icon(Icons.Filled.Remove, contentDescription = "Decrease")
                }
                Text("${line.qty}", fontWeight = FontWeight.Bold)
                IconButton(onClick = { onQty(line.qty + 1) }) {
                    Icon(Icons.Filled.Add, contentDescription = "Increase")
                }
            }
        }
    }
}

// ---------------------------------------------------------------- checkout

@Composable
private fun CheckoutScreen(state: UiState, viewModel: AppViewModel) {
    var name by remember { mutableStateOf(state.account?.name ?: "") }
    var phone by remember { mutableStateOf(state.account?.phoneE164 ?: "") }
    var address by remember { mutableStateOf("") }
    var area by remember { mutableStateOf("") }
    var prescriptionRef by remember { mutableStateOf("") }
    var fulfilment by remember { mutableStateOf(Fulfilment.DELIVERY) }
    var formError by remember { mutableStateOf<String?>(null) }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("Checkout", fontSize = 20.sp, fontWeight = FontWeight.Bold)

        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Fulfilment.entries.forEach { option ->
                FilterChip(
                    selected = fulfilment == option,
                    onClick = { fulfilment = option },
                    label = { Text(option.label) },
                )
            }
        }
        Text(
            if (fulfilment == Fulfilment.DELIVERY)
                "Pay cash on delivery (COD)."
            else "Pay at the counter when you pick up.",
            fontSize = 13.sp, color = Color.Gray,
        )

        OutlinedTextField(name, { name = it }, label = { Text("Your name *") },
            modifier = Modifier.fillMaxWidth(), singleLine = true)
        OutlinedTextField(
            phone, { phone = it }, label = { Text("Mobile number (verified)") },
            supportingText = { Text("Orders are placed from your verified mobile number") },
            modifier = Modifier.fillMaxWidth(), singleLine = true, readOnly = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone),
        )
        if (fulfilment == Fulfilment.DELIVERY) {
            OutlinedTextField(address, { address = it }, label = { Text("Delivery address *") },
                modifier = Modifier.fillMaxWidth())
            OutlinedTextField(area, { area = it }, label = { Text("Area / mohalla") },
                modifier = Modifier.fillMaxWidth(), singleLine = true)
        }

        if (state.cartHasNarcotic) {
            Surface(color = CityGoldSoft, shape = RoundedCornerShape(14.dp)) {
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
                        modifier = Modifier.fillMaxWidth(),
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

        Card(colors = CardDefaults.cardColors(containerColor = Color.White),
            shape = RoundedCornerShape(14.dp)) {
            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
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
                    fontSize = 12.sp, color = Color.Gray)
            }
        }

        (formError ?: state.submitError)?.let {
            Text(it, color = MaterialTheme.colorScheme.error)
        }

        Button(
            onClick = {
                formError = when {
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
            },
            enabled = !state.submitting && state.cart.isNotEmpty(),
            modifier = Modifier.fillMaxWidth().height(54.dp),
            colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
            shape = RoundedCornerShape(14.dp),
        ) {
            if (state.submitting) {
                CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
                Spacer(Modifier.width(10.dp))
                Text("Sending order…")
            } else {
                Text("Place order", fontSize = 16.sp)
            }
        }
    }
}

// ------------------------------------------------------------------ status

@Composable
private fun StatusScreen(state: UiState, viewModel: AppViewModel) {
    val status = state.orderStatus
    if (state.lastOrderKey == null || status == null) {
        Centered {
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Text("No order yet", fontWeight = FontWeight.Bold, fontSize = 17.sp)
                Spacer(Modifier.height(8.dp))
                Text("When you place an order, its live status will appear here.",
                    modifier = Modifier.padding(horizontal = 32.dp))
                Spacer(Modifier.height(14.dp))
                Button(onClick = { viewModel.go(Screen.PRODUCTS) }) { Text("Browse medicines") }
            }
        }
        return
    }
    Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Card(colors = CardDefaults.cardColors(containerColor = Color.White),
            shape = RoundedCornerShape(16.dp)) {
            Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(Icons.Filled.CheckCircle, null, Modifier.size(40.dp), tint = CityGreen)
                Text(status.friendlyStatus, fontSize = 19.sp, fontWeight = FontWeight.Bold)
                if (status.reference.isNotBlank()) {
                    Text("Order no: ${status.reference}", color = CityGold,
                        fontWeight = FontWeight.Bold)
                }
                if (status.message.isNotBlank()) Text(status.message)
                status.confirmedTotal?.let {
                    Text("Confirmed total: ${formatRs(it)}", fontWeight = FontWeight.Bold)
                }
                status.deliveryFee?.let {
                    Text("Delivery fee: ${formatRs(it)}")
                }
                Text(
                    "The pharmacy will call your mobile number to confirm. " +
                        "Keep your phone reachable.",
                    fontSize = 13.sp, color = Color.Gray,
                )
            }
        }
        OutlinedButton(
            onClick = { viewModel.go(Screen.PRODUCTS) },
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Order more medicines") }
    }
}

@Composable
private fun AccountScreen(state: UiState, viewModel: AppViewModel) {
    val account = state.account
    Column(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text("My account", fontSize = 20.sp, fontWeight = FontWeight.Bold)
        Card(colors = CardDefaults.cardColors(containerColor = Color.White),
            shape = RoundedCornerShape(16.dp)) {
            Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (!account?.name.isNullOrBlank()) {
                    Text(account!!.name, fontWeight = FontWeight.Bold, fontSize = 17.sp)
                }
                Text("Mobile: ${account?.phoneE164 ?: ""}")
                if (!account?.email.isNullOrBlank()) Text("Email: ${account!!.email}")
                Text(
                    if (account?.phoneVerified == true) "Mobile verified ✓" else "Mobile not verified",
                    color = CityGreen, fontWeight = FontWeight.Bold,
                )
            }
        }
        OutlinedButton(
            onClick = { viewModel.logout() },
            modifier = Modifier.fillMaxWidth().height(52.dp),
        ) { Text("Log out") }
    }
}

@Composable
fun Centered(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { content() }
}
