package com.citypharmacy.customer.ui

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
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
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.LocalShipping
import androidx.compose.material.icons.filled.MyLocation
import androidx.compose.material.icons.filled.NotificationsActive
import androidx.compose.material.icons.filled.Place
import androidx.compose.material.icons.filled.ReceiptLong
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.Storefront
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import com.citypharmacy.customer.model.AddressBook
import com.citypharmacy.customer.model.CustomerReceived
import com.citypharmacy.customer.model.Fulfilment
import com.citypharmacy.customer.model.GoogleReview
import com.citypharmacy.customer.model.OrderStatus
import com.citypharmacy.customer.model.PlacedOrder
import com.citypharmacy.customer.model.RefillReminders
import com.citypharmacy.customer.model.SavedAddress
import com.citypharmacy.customer.model.formatRs
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * Phase 3-5 screens/components (Malik 2026-12-18): delivery-fee
 * honesty + free-delivery progress, saved addresses with an
 * OpenStreetMap pin picker (no Google Maps key is bundled), Talk to
 * Pharmacist, My Orders history with reorder/refill, and the
 * once-per-order Google review prompt. Simple, elegant, honest:
 * unpublished fees/hours/links are said to be unpublished.
 */

// ------------------------------------------------------- delivery honesty

@Composable
fun DeliveryProgressCard(
    state: UiState,
    viewModel: AppViewModel,
    showToggle: Boolean = true,
) {
    val quote = state.deliveryQuote
    val profile = state.catalogue.profile
    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(16.dp),
        border = BorderStroke(1.dp, CityBorder),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (showToggle) Fulfilment.entries.forEach { option ->
                    val enabled = when (option) {
                        Fulfilment.DELIVERY -> profile.deliveryEnabled
                        Fulfilment.PICKUP -> profile.pickupEnabled
                    }
                    FilterChip(
                        selected = state.fulfilment == option,
                        onClick = { if (enabled) viewModel.setFulfilment(option) },
                        enabled = enabled,
                        label = {
                            Text(
                                if (option == Fulfilment.DELIVERY) "Delivery" else "Pickup"
                            )
                        },
                        leadingIcon = {
                            Icon(
                                if (option == Fulfilment.DELIVERY) {
                                    Icons.Filled.LocalShipping
                                } else {
                                    Icons.Filled.Storefront
                                },
                                contentDescription = null,
                                modifier = Modifier.size(18.dp),
                            )
                        },
                    )
                }
                Spacer(Modifier.weight(1f))
                Text(
                    quote.feeLabel,
                    color = if (quote.isFree) CityGreen else CityHeading,
                    fontWeight = FontWeight.ExtraBold,
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier.align(Alignment.CenterVertically),
                )
            }
            quote.freeProgress?.let { progress ->
                LinearProgressIndicator(
                    progress = { progress },
                    modifier = Modifier.fillMaxWidth().height(8.dp)
                        .clip(RoundedCornerShape(50)),
                    color = CityGreen,
                    trackColor = CityGreenSoft,
                )
            }
            quote.progressLabel?.let {
                Text(it, color = CityGreenDark, style = MaterialTheme.typography.bodySmall,
                    fontWeight = FontWeight.Bold)
            }
            quote.minimumLabel?.let {
                Text(
                    it,
                    color = if (quote.meetsMinimum) CityMuted else CityGold,
                    style = MaterialTheme.typography.bodySmall,
                    fontWeight = if (quote.meetsMinimum) FontWeight.Normal else FontWeight.Bold,
                )
            }
            if (profile.deliveryAreasNote.isNotBlank() &&
                state.fulfilment == Fulfilment.DELIVERY
            ) {
                Text(
                    profile.deliveryAreasNote,
                    color = CityMuted,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }
    }
}

@Composable
fun PrescriptionWarningCard(state: UiState) {
    val warning = state.prescriptionWarning ?: return
    Surface(color = CityGoldSoft, shape = RoundedCornerShape(14.dp)) {
        Row(
            Modifier.fillMaxWidth().padding(14.dp),
            verticalAlignment = Alignment.Top,
        ) {
            Icon(Icons.Filled.Warning, null, tint = CityGold, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(10.dp))
            Text(
                warning,
                color = CityHeading,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = FontWeight.Bold,
            )
        }
    }
}

@Composable
fun NoticeCard(state: UiState, viewModel: AppViewModel) {
    val notice = state.notice ?: return
    Surface(color = CityMint, shape = RoundedCornerShape(14.dp)) {
        Row(
            Modifier.fillMaxWidth().padding(start = 14.dp, top = 8.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Icon(Icons.Filled.CheckCircle, null, tint = CityGreen, modifier = Modifier.size(20.dp))
            Spacer(Modifier.width(10.dp))
            Text(
                notice,
                color = CityGreenDark,
                style = MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f),
            )
            IconButton(onClick = viewModel::clearNotice) {
                Icon(Icons.Filled.Close, contentDescription = "Dismiss", tint = CityGreen)
            }
        }
    }
}

// ----------------------------------------------------- talk to pharmacist

@Composable
fun TalkToPharmacistCard(state: UiState) {
    val p = state.catalogue.profile
    val openWhatsApp = rememberWhatsAppOpener()
    val openCall = rememberCallOpener()
    Card(
        colors = CardDefaults.cardColors(containerColor = CityMint),
        shape = RoundedCornerShape(16.dp),
        border = BorderStroke(1.dp, CityGreenSoft),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                "Talk to the pharmacist",
                style = MaterialTheme.typography.titleMedium,
                color = CityGreen,
                fontWeight = FontWeight.ExtraBold,
            )
            // Honest hours: pharmacist hours only when published as
            // such; otherwise shop hours, labelled as shop hours.
            when {
                p.pharmacistHours.isNotBlank() -> Row(
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(Icons.Filled.Schedule, null, tint = CityGreen, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Pharmacist hours: ${p.pharmacistHours}",
                        style = MaterialTheme.typography.bodyMedium)
                }
                p.hoursLabel.isNotBlank() -> Row(
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Icon(Icons.Filled.Schedule, null, tint = CityGreen, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text("Shop hours: ${p.hoursLabel}",
                        style = MaterialTheme.typography.bodyMedium)
                }
                else -> Text(
                    "Pharmacist hours are not published yet — message us " +
                        "and we will reply when the shop is open.",
                    color = CityMuted,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            if (p.contactPhone.isBlank()) {
                Text(
                    "The shop has not published a phone / WhatsApp number yet.",
                    color = CityGold,
                    fontWeight = FontWeight.Bold,
                    style = MaterialTheme.typography.bodyMedium,
                )
            } else {
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Box(Modifier.weight(1f)) {
                        PrimaryButton("WhatsApp", onClick = {
                            openWhatsApp(
                                p.contactPhone,
                                "Assalam-o-Alaikum, I would like to talk to the pharmacist.",
                            )
                        })
                    }
                    Box(Modifier.weight(1f)) {
                        SecondaryButton("Call", onClick = { openCall(p.contactPhone) })
                    }
                }
            }
        }
    }
}


// ------------------------------------------------- invoice + received

private fun formatQty(qty: Double): String =
    if (qty % 1.0 == 0.0) qty.toLong().toString() else qty.toString()

/**
 * View Invoice: the pharmacy-published invoice snapshot from the
 * status doc (invoice_items/discount_amount/delivery_fee/invoice_no/
 * invoice_total). The invoice total overrides the order total; item
 * details are shown only when the pharmacy published them.
 */
@Composable
fun InvoiceSection(
    status: OrderStatus,
    fallbackTotal: Double,
    initiallyExpanded: Boolean = true,
) {
    if (!status.hasInvoice) return
    var expanded by remember(status.idempotencyKey) {
        mutableStateOf(initiallyExpanded)
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SecondaryButton(
            if (expanded) "Hide invoice" else "View invoice",
            onClick = { expanded = !expanded },
        )
        if (expanded) {
            Surface(
                color = CityMint,
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, CityGreenSoft),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            Icons.Filled.ReceiptLong, null, tint = CityGreen,
                            modifier = Modifier.size(20.dp),
                        )
                        Spacer(Modifier.width(8.dp))
                        Text(
                            "Invoice" + if (status.invoiceNumber.isNotBlank()) {
                                " no: ${status.invoiceNumber}"
                            } else {
                                ""
                            },
                            fontWeight = FontWeight.ExtraBold,
                            style = MaterialTheme.typography.titleMedium,
                            color = CityHeading,
                        )
                    }
                    if (status.invoiceItems.isEmpty()) {
                        Text(
                            "Item details will appear here when the " +
                                "pharmacy publishes the invoice items.",
                            color = CityMuted,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    } else {
                        status.invoiceItems.forEach { item ->
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.Top,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        "${item.name} × ${formatQty(item.qty)}",
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = if (item.isFree) {
                                            FontWeight.Bold
                                        } else {
                                            FontWeight.Normal
                                        },
                                        color = if (item.isFree) {
                                            CityGreenDark
                                        } else {
                                            CityHeading
                                        },
                                    )
                                    Text(
                                        when {
                                            item.isFree -> "FREE"
                                            item.unitPrice != null ->
                                                "${formatRs(item.unitPrice)} each"
                                            else -> ""
                                        },
                                        color = CityMuted,
                                        style = MaterialTheme.typography.bodySmall,
                                    )
                                }
                                Text(
                                    when {
                                        item.isFree -> "Rs 0"
                                        item.lineTotal != null ->
                                            formatRs(item.lineTotal)
                                        else -> "—"
                                    },
                                    fontWeight = FontWeight.Bold,
                                    color = if (item.isFree) {
                                        CityGreen
                                    } else {
                                        CityHeading
                                    },
                                )
                            }
                        }
                        val itemsTotal = status.invoiceItems
                            .takeIf { items -> items.all { it.lineTotal != null } }
                            ?.sumOf { it.lineTotal ?: 0.0 }
                        if (itemsTotal != null) {
                            Row(
                                Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text("Items total", color = CityMuted)
                                Text(formatRs(itemsTotal))
                            }
                        }
                    }
                    status.effectiveDiscount?.let { discount ->
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text("Discount", color = CityMuted)
                            Text(
                                "- ${formatRs(discount)}",
                                color = CityGold,
                                fontWeight = FontWeight.Bold,
                            )
                        }
                    }
                    when {
                        status.deliveryFee != null -> Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text("Delivery fee", color = CityMuted)
                            Text(
                                if (status.deliveryFee <= 0) {
                                    "FREE"
                                } else {
                                    formatRs(status.deliveryFee)
                                },
                                fontWeight = FontWeight.Bold,
                                color = if (status.deliveryFee <= 0) {
                                    CityGreen
                                } else {
                                    CityHeading
                                },
                            )
                        }
                        status.isPickup -> Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text("Pickup", color = CityMuted)
                            Text("No delivery fee")
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text("Invoice total", fontWeight = FontWeight.ExtraBold)
                        Text(
                            formatRs(status.displayTotal(fallbackTotal)),
                            fontWeight = FontWeight.ExtraBold,
                            color = CityGreen,
                            style = MaterialTheme.typography.titleMedium,
                        )
                    }
                }
            }
        }
    }
}

/**
 * Mark as Received, shown once Dispatched/Delivered/Collected until
 * the customer confirms; then the confirmed state stays visible.
 */
@Composable
fun ReceivedConfirmation(
    status: OrderStatus,
    marking: Boolean,
    onMarkReceived: () -> Unit,
) {
    when {
        status.isReceivedConfirmed -> Surface(
            color = CityMint,
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(
                Modifier.padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Icon(
                    Icons.Filled.CheckCircle, null, tint = CityGreen,
                    modifier = Modifier.size(20.dp),
                )
                Spacer(Modifier.width(10.dp))
                Text(
                    "Receipt confirmed — thank you.",
                    color = CityGreenDark,
                    fontWeight = FontWeight.Bold,
                )
            }
        }
        CustomerReceived.canMarkReceived(status) -> Column(
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            PrimaryButton(
                "Mark as Received",
                onClick = onMarkReceived,
                busy = marking,
            )
            Text(
                "Tap once the medicines are in your hand.",
                color = CityMuted,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}


/** Doctor / patient names on the order, once the desk syncs them. */
@Composable
fun PrescriptionDetailsCard(status: OrderStatus) {
    if (status.prescriptionDoctorName.isBlank()
        && status.prescriptionPatientName.isBlank()) return
    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(16.dp),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text("Prescription",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.ExtraBold,
                color = CityGreen)
            if (status.prescriptionDoctorName.isNotBlank()) {
                Text("Doctor: ${status.prescriptionDoctorName}",
                    style = MaterialTheme.typography.bodyMedium)
            }
            if (status.prescriptionPatientName.isNotBlank()) {
                Text("Patient: ${status.prescriptionPatientName}",
                    style = MaterialTheme.typography.bodyMedium)
            }
            when (status.prescriptionStatus.lowercase()) {
                "pending_review", "reference_only" -> Text(
                    "Awaiting pharmacist review.",
                    color = CityGold, fontWeight = FontWeight.Bold,
                    style = MaterialTheme.typography.bodySmall)
                "accepted" -> Text(
                    "Accepted by the pharmacist.",
                    color = CityGreen, fontWeight = FontWeight.Bold,
                    style = MaterialTheme.typography.bodySmall)
            }
        }
    }
}

/** Prescription rejected: reason + upload genuine/new for same order. */
@Composable
fun PrescriptionRejectedCard(state: UiState, viewModel: AppViewModel, status: OrderStatus) {
    if (!status.isPrescriptionRejected) return
    val active = state.reuploadOrderKey == status.idempotencyKey
    Card(
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.errorContainer),
        shape = RoundedCornerShape(16.dp),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Prescription rejected",
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.ExtraBold,
                color = MaterialTheme.colorScheme.onErrorContainer)
            Text(
                "Please upload a genuine / new prescription. Your order " +
                    "stays on hold until the pharmacist accepts it." +
                    if (status.prescriptionRejectReason.isNotBlank()) {
                        "\nReason: ${status.prescriptionRejectReason}"
                    } else "",
                color = MaterialTheme.colorScheme.onErrorContainer,
                style = MaterialTheme.typography.bodyMedium)
            if (!active) {
                PrimaryButton("Upload new prescription", onClick = {
                    viewModel.startPrescriptionReupload(status.idempotencyKey)
                })
            } else {
                PrescriptionUploadSection(
                    attachments = state.prescriptionAttachments,
                    error = state.prescriptionError,
                    onAddFiles = { uris, localPath, fallback ->
                        viewModel.addPrescriptionFiles(uris, localPath, fallback) },
                    onReplaceFile = { id, uri, localPath, fallback ->
                        viewModel.replacePrescriptionFile(id, uri, localPath, fallback) },
                    onRemoveFile = { viewModel.removePrescriptionFile(it) },
                    onRetryUpload = { viewModel.retryPrescriptionUpload(it) },
                    onCancelUpload = { viewModel.cancelPrescriptionUpload(it) },
                    onClearError = { viewModel.clearPrescriptionError() },
                )
                PrimaryButton(
                    "Send new prescription to pharmacy",
                    onClick = { viewModel.submitPrescriptionReupload() },
                    busy = state.reuploadSubmitting,
                    enabled = state.uploadedPrescriptionFiles.isNotEmpty() &&
                        !state.hasUnfinishedPrescriptionUploads,
                )
            }
        }
    }
}


/**
 * Asks for POST_NOTIFICATIONS once when order tracking opens (Android
 * 13+), so listener-driven stage notifications can actually post.
 * Denied is fine: the in-app banner/timeline still shows every stage.
 */
@Composable
fun RequestOrderNotificationPermission() {
    val context = LocalContext.current
    val launcher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* granted or not, tracking works either way */ }
    LaunchedEffect(Unit) {
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(
                context, Manifest.permission.POST_NOTIFICATIONS,
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}

// ---------------------------------------------------------- google review

@Composable
fun GoogleReviewPromptCard(
    state: UiState,
    viewModel: AppViewModel,
    status: OrderStatus?,
) {
    if (!state.shouldPromptReview(status) || status == null) return
    val url = GoogleReview.validUrl(state.catalogue.profile.googleReviewUrl) ?: return
    val context = LocalContext.current
    Card(
        colors = CardDefaults.cardColors(containerColor = CityGoldSoft),
        shape = RoundedCornerShape(16.dp),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row {
                repeat(5) {
                    Icon(
                        Icons.Filled.Star, null, tint = CityGold,
                        modifier = Modifier.size(22.dp),
                    )
                }
            }
            Text(
                if (status.isPickup) {
                    "You collected your order — how did we do?"
                } else {
                    "Your order was delivered — how did we do?"
                },
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.ExtraBold,
                color = CityHeading,
            )
            Text(
                "A short Google review helps other patients find us. " +
                    "Thank you!",
                color = CityMuted,
                style = MaterialTheme.typography.bodyMedium,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.weight(1f)) {
                    PrimaryButton("Review on Google", onClick = {
                        viewModel.markReviewPrompted(status.idempotencyKey)
                        openExternalUrl(context, url)
                    })
                }
                Box(Modifier.weight(1f)) {
                    SecondaryButton("Not now", onClick = {
                        viewModel.markReviewPrompted(status.idempotencyKey)
                    })
                }
            }
        }
    }
}

// ------------------------------------------------------------- addresses

@Composable
fun AddressesScreen(state: UiState, viewModel: AppViewModel) {
    var editing by remember { mutableStateOf<SavedAddress?>(null) }
    var adding by remember { mutableStateOf(false) }
    Column(Modifier.fillMaxSize()) {
        Column(
            Modifier.padding(horizontal = CityDimens.screenPadding, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text("Saved addresses", style = MaterialTheme.typography.headlineSmall)
            Text(
                "Kept on this phone only. Your default address fills " +
                    "checkout automatically.",
                color = CityMuted,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        NoticeCard(state, viewModel)
        LazyColumn(
            Modifier.weight(1f),
            contentPadding = PaddingValues(CityDimens.screenPadding),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (state.savedAddresses.isEmpty()) {
                item {
                    EmptyStateCard(
                        title = "No saved address yet",
                        body = "Add your home or office address once, drop a " +
                            "map pin, and checkout becomes one tap.",
                        action = "Add address",
                        onAction = { adding = true },
                    )
                }
            }
            items(state.savedAddresses, key = { it.id }) { address ->
                Card(
                    colors = CardDefaults.cardColors(containerColor = Color.White),
                    shape = RoundedCornerShape(16.dp),
                    border = BorderStroke(
                        if (address.isDefault) 2.dp else 1.dp,
                        if (address.isDefault) CityGreen else CityBorder,
                    ),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Icon(Icons.Filled.Home, null, tint = CityGreen)
                            Spacer(Modifier.width(8.dp))
                            Text(
                                address.label,
                                fontWeight = FontWeight.ExtraBold,
                                style = MaterialTheme.typography.titleMedium,
                                modifier = Modifier.weight(1f),
                            )
                            if (address.isDefault) {
                                CityPill("DEFAULT", CityGreen, Color.White)
                            }
                        }
                        Text(address.summary, style = MaterialTheme.typography.bodyMedium)
                        if (address.hasPin) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Icon(
                                    Icons.Filled.Place, null, tint = CityGold,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(Modifier.width(4.dp))
                                Text(
                                    "Pin: ${AddressBook.pinLabel(address.latitude, address.longitude)}",
                                    color = CityMuted,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            if (!address.isDefault) {
                                TextButton(onClick = { viewModel.setDefaultAddress(address.id) }) {
                                    Text("Make default")
                                }
                            }
                            TextButton(onClick = { editing = address }) {
                                Icon(Icons.Filled.Edit, null, Modifier.size(16.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("Edit")
                            }
                            TextButton(onClick = { viewModel.deleteAddress(address.id) }) {
                                Icon(
                                    Icons.Filled.Delete, null, Modifier.size(16.dp),
                                    tint = MaterialTheme.colorScheme.error,
                                )
                                Spacer(Modifier.width(4.dp))
                                Text(
                                    "Delete",
                                    color = MaterialTheme.colorScheme.error,
                                )
                            }
                        }
                    }
                }
            }
        }
        Column(Modifier.padding(CityDimens.screenPadding)) {
            PrimaryButton("Add address", onClick = { adding = true })
        }
    }
    if (adding) {
        AddressEditorDialog(
            initial = SavedAddress(id = "", label = "Home", address = ""),
            onDismiss = { adding = false },
            onSave = {
                viewModel.saveAddress(it)
                adding = false
            },
        )
    }
    editing?.let { address ->
        AddressEditorDialog(
            initial = address,
            onDismiss = { editing = null },
            onSave = {
                viewModel.saveAddress(it)
                editing = null
            },
        )
    }
}

@Composable
fun AddressEditorDialog(
    initial: SavedAddress,
    onDismiss: () -> Unit,
    onSave: (SavedAddress) -> Unit,
) {
    // Saveable so a half-typed address survives rotation/process
    // death; keyed by the edited address id so reopening the editor
    // for a different address never restores the previous one's text.
    var label by rememberSaveable(initial.id, key = "address_label") {
        mutableStateOf(initial.label)
    }
    var address by rememberSaveable(initial.id, key = "address_address") {
        mutableStateOf(initial.address)
    }
    var area by rememberSaveable(initial.id, key = "address_area") {
        mutableStateOf(initial.area)
    }
    var latitude by rememberSaveable(initial.id, key = "address_latitude") {
        mutableStateOf(initial.latitude)
    }
    var longitude by rememberSaveable(initial.id, key = "address_longitude") {
        mutableStateOf(initial.longitude)
    }
    var isDefault by rememberSaveable(initial.id, key = "address_is_default") {
        mutableStateOf(initial.isDefault)
    }
    var showMap by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (initial.id.isBlank()) "Add address" else "Edit address") },
        text = {
            Column(
                Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("Home", "Office", "Other").forEach { preset ->
                        FilterChip(
                            selected = label == preset,
                            onClick = { label = preset },
                            label = { Text(preset) },
                        )
                    }
                }
                OutlinedTextField(
                    label, { label = it },
                    label = { Text("Label") }, singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(CityDimens.fieldRadius),
                )
                OutlinedTextField(
                    address, { address = it },
                    label = { Text("Address *") },
                    placeholder = { Text("House, street, block") },
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(CityDimens.fieldRadius),
                )
                OutlinedTextField(
                    area, { area = it },
                    label = { Text("Area / mohalla") }, singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(CityDimens.fieldRadius),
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
                            "Pin set — tap to adjust"
                        } else {
                            "Drop a map pin (optional)"
                        },
                        color = CityGreen,
                        fontWeight = FontWeight.Bold,
                    )
                }
                if (latitude != null && longitude != null) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            AddressBook.pinLabel(latitude, longitude),
                            color = CityMuted,
                            style = MaterialTheme.typography.bodySmall,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = { latitude = null; longitude = null }) {
                            Text("Remove pin")
                        }
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = isDefault, onCheckedChange = { isDefault = it })
                    Text("Use as default address")
                }
                error?.let {
                    Text(it, color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = {
            TextButton(onClick = {
                if (address.isBlank()) {
                    error = "Please enter the address."
                } else {
                    onSave(
                        initial.copy(
                            label = label.ifBlank { "Home" },
                            address = address.trim(),
                            area = area.trim(),
                            latitude = latitude,
                            longitude = longitude,
                            isDefault = isDefault,
                        )
                    )
                }
            }) { Text("SAVE", fontWeight = FontWeight.ExtraBold) }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
    )
    if (showMap) {
        MapPinPickerDialog(
            initialLatitude = latitude,
            initialLongitude = longitude,
            onDismiss = { showMap = false },
            onConfirm = { lat, lng ->
                latitude = lat
                longitude = lng
                showMap = false
            },
        )
    }
}

// ------------------------------------------------------------ map picker

/**
 * OpenStreetMap pin picker in a WebView (no Google Maps API key is
 * bundled with the app). Tiles come from tile.openstreetmap.org with
 * attribution; the pin stays centred — drag the map under it, zoom
 * with +/-, or tap "Use my location". Manual latitude/longitude
 * entry is the always-available fallback.
 */
// MissingPermission: location is only read after the runtime
// permission check in the "Use my location" button below.
@SuppressLint("SetJavaScriptEnabled", "MissingPermission")
@Composable
fun MapPinPickerDialog(
    initialLatitude: Double?,
    initialLongitude: Double?,
    onDismiss: () -> Unit,
    onConfirm: (Double, Double) -> Unit,
) {
    val context = LocalContext.current
    var latitude by rememberSaveable(key = "map_latitude") {
        mutableStateOf(initialLatitude)
    }
    var longitude by rememberSaveable(key = "map_longitude") {
        mutableStateOf(initialLongitude)
    }
    var latText by rememberSaveable(key = "map_lat_text") {
        mutableStateOf(initialLatitude?.let { "%.6f".format(it) } ?: "")
    }
    var lngText by rememberSaveable(key = "map_lng_text") {
        mutableStateOf(initialLongitude?.let { "%.6f".format(it) } ?: "")
    }
    var locationNote by remember { mutableStateOf<String?>(null) }
    var webView by remember { mutableStateOf<WebView?>(null) }

    fun applyPin(lat: Double, lng: Double, moveMap: Boolean) {
        latitude = lat
        longitude = lng
        latText = "%.6f".format(lat)
        lngText = "%.6f".format(lng)
        if (moveMap) {
            webView?.evaluateJavascript("setCenter($lat,$lng,16)", null)
        }
    }

    fun useMyLocation() {
        val manager = context.getSystemService(LocationManager::class.java)
        if (manager == null) {
            locationNote = "Location is not available on this phone — drag the map instead."
            return
        }
        val providers = listOf(
            LocationManager.GPS_PROVIDER,
            LocationManager.NETWORK_PROVIDER,
        ).filter { runCatching { manager.isProviderEnabled(it) }.getOrDefault(false) }
        if (providers.isEmpty()) {
            locationNote = "Turn on phone location, or drag the map to your home."
            return
        }
        locationNote = "Finding your location…"
        try {
            val lastKnown = providers.mapNotNull {
                runCatching { manager.getLastKnownLocation(it) }.getOrNull()
            }.maxByOrNull { it.time }
            if (lastKnown != null) {
                applyPin(lastKnown.latitude, lastKnown.longitude, moveMap = true)
                locationNote = "Pin moved to your location — drag to fine-tune."
            }
            val listener = object : LocationListener {
                override fun onLocationChanged(location: Location) {
                    applyPin(location.latitude, location.longitude, moveMap = true)
                    locationNote = "Pin moved to your location — drag to fine-tune."
                    runCatching { manager.removeUpdates(this) }
                }
            }
            providers.forEach { provider ->
                runCatching {
                    manager.requestLocationUpdates(
                        provider, 0L, 0f, listener, Looper.getMainLooper(),
                    )
                }
            }
            Handler(Looper.getMainLooper()).postDelayed({
                runCatching { manager.removeUpdates(listener) }
                if (locationNote == "Finding your location…") {
                    locationNote =
                        "Could not get your location — drag the map to your home."
                }
            }, 15_000)
        } catch (e: SecurityException) {
            locationNote = "Location permission was not granted — drag the map instead."
        }
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        if (grants.values.any { it }) {
            useMyLocation()
        } else {
            locationNote = "Location permission was not granted — drag the map instead."
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Surface(
            color = Color.White,
            shape = RoundedCornerShape(20.dp),
            modifier = Modifier.fillMaxSize().padding(12.dp),
        ) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            "Drop your pin",
                            style = MaterialTheme.typography.titleLarge,
                            fontWeight = FontWeight.ExtraBold,
                            color = CityHeading,
                        )
                        Text(
                            "Drag the map so the pin sits on your home.",
                            color = CityMuted,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    IconButton(onClick = onDismiss) {
                        Icon(Icons.Filled.Close, contentDescription = "Close map")
                    }
                }
                Box(
                    Modifier.fillMaxWidth().weight(1f)
                        .clip(RoundedCornerShape(16.dp))
                ) {
                    AndroidView(
                        modifier = Modifier.fillMaxSize(),
                        factory = { ctx ->
                            WebView(ctx).apply {
                                settings.javaScriptEnabled = true
                                settings.domStorageEnabled = true
                                addJavascriptInterface(
                                    object {
                                        @JavascriptInterface
                                        fun onMove(lat: Double, lng: Double) {
                                            Handler(Looper.getMainLooper()).post {
                                                latitude = lat
                                                longitude = lng
                                                latText = "%.6f".format(lat)
                                                lngText = "%.6f".format(lng)
                                            }
                                        }
                                    },
                                    "AndroidPin",
                                )
                                loadDataWithBaseURL(
                                    "https://tile.openstreetmap.org/",
                                    osmPinHtml(initialLatitude, initialLongitude),
                                    "text/html",
                                    "UTF-8",
                                    null,
                                )
                                webView = this
                            }
                        },
                    )
                    // Fixed centre pin.
                    Icon(
                        Icons.Filled.Place,
                        contentDescription = "Map pin",
                        tint = CityGold,
                        modifier = Modifier.align(Alignment.Center)
                            .padding(bottom = 36.dp).size(44.dp),
                    )
                    Column(
                        Modifier.align(Alignment.CenterEnd).padding(end = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        MapZoomButton("+") {
                            webView?.evaluateJavascript("zoomBy(1)", null)
                        }
                        MapZoomButton("−") {
                            webView?.evaluateJavascript("zoomBy(-1)", null)
                        }
                    }
                    Surface(
                        color = Color.White.copy(alpha = 0.85f),
                        shape = RoundedCornerShape(8.dp),
                        modifier = Modifier.align(Alignment.BottomEnd).padding(8.dp),
                    ) {
                        Text(
                            "© OpenStreetMap contributors",
                            fontSize = 10.sp,
                            color = CityMuted,
                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp),
                        )
                    }
                }
                OutlinedButton(
                    onClick = {
                        val granted = listOf(
                            Manifest.permission.ACCESS_FINE_LOCATION,
                            Manifest.permission.ACCESS_COARSE_LOCATION,
                        ).any {
                            ContextCompat.checkSelfPermission(context, it) ==
                                PackageManager.PERMISSION_GRANTED
                        }
                        if (granted) {
                            useMyLocation()
                        } else {
                            permissionLauncher.launch(
                                arrayOf(
                                    Manifest.permission.ACCESS_FINE_LOCATION,
                                    Manifest.permission.ACCESS_COARSE_LOCATION,
                                )
                            )
                        }
                    },
                    modifier = Modifier.fillMaxWidth().height(52.dp),
                    shape = RoundedCornerShape(14.dp),
                ) {
                    Icon(Icons.Filled.MyLocation, null, tint = CityGreen)
                    Spacer(Modifier.width(8.dp))
                    Text("USE MY LOCATION", color = CityGreen, fontWeight = FontWeight.Bold)
                }
                locationNote?.let {
                    Text(it, color = CityMuted, style = MaterialTheme.typography.bodySmall)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        latText,
                        { value ->
                            latText = value
                            AddressBook.parseLatitude(value)?.let { latitude = it }
                        },
                        label = { Text("Latitude") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(CityDimens.fieldRadius),
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Decimal,
                        ),
                    )
                    OutlinedTextField(
                        lngText,
                        { value ->
                            lngText = value
                            AddressBook.parseLongitude(value)?.let { longitude = it }
                        },
                        label = { Text("Longitude") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(CityDimens.fieldRadius),
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Decimal,
                        ),
                    )
                }
                val pinValid = latitude != null && longitude != null &&
                    AddressBook.parseLatitude(latText) != null &&
                    AddressBook.parseLongitude(lngText) != null
                PrimaryButton(
                    text = "Confirm pin",
                    enabled = pinValid,
                    onClick = {
                        val lat = AddressBook.parseLatitude(latText)
                        val lng = AddressBook.parseLongitude(lngText)
                        if (lat != null && lng != null) onConfirm(lat, lng)
                    },
                )
                Text(
                    "No pin yet? Drag the map, use your location, or type " +
                        "coordinates. The written address still matters most.",
                    color = CityMuted,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }
    }
}

@Composable
private fun MapZoomButton(label: String, onClick: () -> Unit) {
    Surface(
        color = Color.White,
        shape = RoundedCornerShape(12.dp),
        shadowElevation = 4.dp,
        modifier = Modifier.size(44.dp).clickable { onClick() },
    ) {
        Box(contentAlignment = Alignment.Center) {
            Text(label, fontSize = 22.sp, fontWeight = FontWeight.ExtraBold, color = CityGreen)
        }
    }
}

/** Minimal slippy-map: OSM tiles, drag to pan, centre = pin. */
private fun osmPinHtml(latitude: Double?, longitude: Double?): String {
    // No saved pin: start over Pakistan at country zoom rather than
    // pretending to know the customer's street.
    val lat = latitude ?: 30.3753
    val lng = longitude ?: 69.3451
    val zoom = if (latitude != null && longitude != null) 16 else 6
    return """
<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<style>html,body{margin:0;height:100%;overflow:hidden;background:#DDEEE5;touch-action:none}
#map{position:absolute;inset:0}img{position:absolute;width:256px;height:256px;user-select:none;-webkit-user-drag:none}</style>
</head><body><div id="map"></div><script>
var lat=$lat,lng=$lng,zoom=$zoom;
var map=document.getElementById('map');
function worldSize(){return 256*Math.pow(2,zoom);}
function toXY(la,ln){var s=worldSize();var x=(ln+180)/360*s;
var sin=Math.sin(la*Math.PI/180);var y=(0.5-Math.log((1+sin)/(1-sin))/(4*Math.PI))*s;return[x,y];}
function toLatLng(x,y){var s=worldSize();var ln=x/s*360-180;
var n=Math.PI-2*Math.PI*y/s;var la=180/Math.PI*Math.atan(0.5*(Math.exp(n)-Math.exp(-n)));return[la,ln];}
function render(){
 var w=map.clientWidth,h=map.clientHeight,c=toXY(lat,lng);
 var x0=c[0]-w/2,y0=c[1]-h/2,n=Math.pow(2,zoom),html='';
 var tx0=Math.floor(x0/256),tx1=Math.floor((x0+w)/256);
 var ty0=Math.floor(y0/256),ty1=Math.floor((y0+h)/256);
 for(var tx=tx0;tx<=tx1;tx++){for(var ty=ty0;ty<=ty1;ty++){
  if(ty<0||ty>=n)continue;
  var wx=((tx%n)+n)%n;
  html+='<img src="https://tile.openstreetmap.org/'+zoom+'/'+wx+'/'+ty+'.png" style="left:'+(tx*256-x0)+'px;top:'+(ty*256-y0)+'px">';
 }}
 map.innerHTML=html;
}
function report(){if(window.AndroidPin)AndroidPin.onMove(lat,lng);}
function setCenter(la,ln,z){lat=la;lng=ln;if(z)zoom=z;render();report();}
function zoomBy(d){zoom=Math.max(3,Math.min(19,zoom+d));render();report();}
var drag=null;
map.addEventListener('pointerdown',function(e){drag={x:e.clientX,y:e.clientY};map.setPointerCapture(e.pointerId);});
map.addEventListener('pointermove',function(e){
 if(!drag)return;
 var dx=e.clientX-drag.x,dy=e.clientY-drag.y;drag={x:e.clientX,y:e.clientY};
 var c=toXY(lat,lng),ll=toLatLng(c[0]-dx,c[1]-dy);
 lat=Math.max(-85,Math.min(85,ll[0]));lng=((ll[1]+540)%360)-180;render();
});
function endDrag(){if(drag){drag=null;report();}}
map.addEventListener('pointerup',endDrag);
map.addEventListener('pointercancel',endDrag);
window.addEventListener('resize',render);
render();
</script></body></html>
""".trimIndent()
}

// ---------------------------------------------------------------- orders

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun OrdersScreen(state: UiState, viewModel: AppViewModel) {
    var refillFor by remember { mutableStateOf<PlacedOrder?>(null) }
    val now = System.currentTimeMillis()
    val dueReminders = state.refillReminders.filter { it.isDue(now) }
    Column(Modifier.fillMaxSize()) {
        Column(
            Modifier.padding(horizontal = CityDimens.screenPadding, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text("My orders", style = MaterialTheme.typography.headlineSmall)
            Text(
                "Orders placed from this phone, with live pharmacy status. " +
                    "Pull down to refresh.",
                color = CityMuted,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        Column(
            Modifier.padding(horizontal = CityDimens.screenPadding),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            NoticeCard(state, viewModel)
            dueReminders.forEach { reminder ->
                Surface(color = CityGoldSoft, shape = RoundedCornerShape(14.dp)) {
                    Row(
                        Modifier.fillMaxWidth().padding(14.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Icon(
                            Icons.Filled.NotificationsActive, null, tint = CityGold,
                            modifier = Modifier.size(20.dp),
                        )
                        Spacer(Modifier.width(10.dp))
                        Column(Modifier.weight(1f)) {
                            Text(
                                "Refill due: ${reminder.summary}",
                                fontWeight = FontWeight.Bold,
                                style = MaterialTheme.typography.bodyMedium,
                            )
                            Text(
                                "Reorder below, or dismiss this reminder.",
                                color = CityMuted,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                        TextButton(onClick = {
                            viewModel.deleteRefillReminder(reminder.orderKey)
                        }) { Text("Dismiss") }
                    }
                }
            }
        }
        // Pull-to-refresh comes from the shell wrapper (App.kt
        // routing): a pull re-reads every order from the server and
        // re-attaches the live listeners. The empty state is
        // scrollable (Centered) so it can be pulled too.
        Box(Modifier.weight(1f).fillMaxWidth()) {
            if (state.placedOrders.isEmpty()) {
                Centered {
                    EmptyStateCard(
                        title = "No orders yet",
                        body = "When you place an order it will appear here " +
                            "with its live status, ready to reorder.",
                        action = "Browse medicines",
                        onAction = { viewModel.go(Screen.PRODUCTS) },
                    )
                }
            } else {
                LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(CityDimens.screenPadding),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    items(state.placedOrders, key = { it.key }) { order ->
                        OrderHistoryCard(
                            state = state,
                            viewModel = viewModel,
                            order = order,
                            onRefill = { refillFor = order },
                        )
                    }
                }
            }
        }
    }
    refillFor?.let { order ->
        RefillReminderDialog(
            order = order,
            onDismiss = { refillFor = null },
            onPick = { days ->
                viewModel.setRefillReminder(order, days)
                refillFor = null
            },
        )
    }
}

@Composable
private fun OrderHistoryCard(
    state: UiState,
    viewModel: AppViewModel,
    order: PlacedOrder,
    onRefill: () -> Unit,
) {
    val status = state.statusFor(order.key)
    val reminder = state.refillReminders.firstOrNull { it.orderKey == order.key }
    val dateLabel = remember(order.placedAtMillis) {
        if (order.placedAtMillis > 0) {
            SimpleDateFormat("d MMM yyyy, h:mm a", Locale.US)
                .format(Date(order.placedAtMillis))
        } else {
            ""
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
    Card(
        colors = CardDefaults.cardColors(containerColor = Color.White),
        shape = RoundedCornerShape(16.dp),
        border = BorderStroke(1.dp, CityBorder),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(
            Modifier.padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                Modifier.fillMaxWidth().clickable { viewModel.openOrder(order.key) },
                verticalAlignment = Alignment.Top,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(
                        status?.reference?.takeIf { it.isNotBlank() }
                            ?.let { "Order $it" }
                            ?: "Order placed",
                        fontWeight = FontWeight.ExtraBold,
                        style = MaterialTheme.typography.titleMedium,
                    )
                    if (dateLabel.isNotBlank()) {
                        Text(dateLabel, color = CityMuted,
                            style = MaterialTheme.typography.bodySmall)
                    }
                    Text(
                        (if (order.fulfilment == "pickup") "Pickup" else "Delivery") +
                            if (order.addressLabel.isNotBlank()) {
                                " · ${order.addressLabel}"
                            } else {
                                ""
                            },
                        color = CityMuted,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                CityPill(
                    status?.friendlyStatus ?: "Order received — waiting for the pharmacy",
                    CityGreenSoft,
                    CityGreenDark,
                )
            }
            order.lines.forEach { line ->
                Row(Modifier.fillMaxWidth()) {
                    Text(
                        "${line.name} (${line.optionLabel}) × ${line.qty}",
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.weight(1f),
                    )
                    Text(formatRs(line.lineTotal), style = MaterialTheme.typography.bodyMedium)
                }
            }
            if (order.couponCode.isNotBlank()) {
                Text(
                    "Coupon ${order.couponCode}" + when {
                        status?.effectiveDiscount != null ->
                            " — discount applied (see invoice)"
                        else -> " — checked by the pharmacy at confirmation"
                    },
                    color = CityGold,
                    fontWeight = FontWeight.Bold,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(
                    when {
                        status?.invoiceTotal != null -> "Invoice total"
                        status?.confirmedTotal != null -> "Confirmed total"
                        else -> "Medicines total"
                    },
                    color = CityMuted,
                )
                Text(
                    formatRs(
                        status?.displayTotal(order.medicinesTotal)
                            ?: order.medicinesTotal
                    ),
                    fontWeight = FontWeight.ExtraBold,
                    color = CityGreen,
                )
            }
            status?.effectiveDiscount?.let {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Discount", color = CityMuted)
                    Text(
                        "- ${formatRs(it)}",
                        color = CityGold,
                        fontWeight = FontWeight.Bold,
                    )
                }
            }
            status?.deliveryFee?.let {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                    Text("Delivery fee", color = CityMuted)
                    Text(if (it <= 0) "FREE" else formatRs(it))
                }
            }
            if (status != null) {
                InvoiceSection(
                    status = status,
                    fallbackTotal = order.medicinesTotal,
                    initiallyExpanded = false,
                )
                ReceivedConfirmation(
                    status = status,
                    marking = status.idempotencyKey in state.receivedMarkingKeys,
                    onMarkReceived = { viewModel.markOrderReceived(status) },
                )
                PrescriptionDetailsCard(status)
                PrescriptionRejectedCard(state, viewModel, status)
            }
            if (reminder != null) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Icon(
                        Icons.Filled.NotificationsActive, null, tint = CityGold,
                        modifier = Modifier.size(18.dp),
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        if (reminder.isDue(System.currentTimeMillis())) {
                            "Refill reminder due now"
                        } else {
                            "Refill reminder in ${reminder.days} days (" +
                                SimpleDateFormat("d MMM", Locale.US)
                                    .format(Date(reminder.dueAtMillis)) + ")"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = {
                        viewModel.deleteRefillReminder(order.key)
                    }) { Text("Remove") }
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.weight(1f)) {
                    PrimaryButton("Reorder", onClick = { viewModel.reorder(order) })
                }
                Box(Modifier.weight(1f)) {
                    SecondaryButton(
                        if (reminder == null) "Refill reminder" else "Change reminder",
                        onClick = onRefill,
                    )
                }
            }
            TextButton(onClick = { viewModel.openOrder(order.key) }) {
                Icon(Icons.Filled.Refresh, null, Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text("Track this order")
            }
        }
    }
    GoogleReviewPromptCard(state, viewModel, status)
    }
}

@Composable
fun RefillReminderDialog(
    order: PlacedOrder,
    onDismiss: () -> Unit,
    onPick: (Int) -> Unit,
) {
    val context = LocalContext.current
    var pendingDays by remember { mutableStateOf<Int?>(null) }
    val notificationLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {
        // Granted or not, the reminder is set: the in-app list in
        // My Orders shows it due either way.
        pendingDays?.let(onPick)
        pendingDays = null
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Refill reminder") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    "Remind me to reorder ${order.summary.ifBlank { "these medicines" }} after:",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RefillReminders.DAY_CHOICES.forEach { days ->
                        FilterChip(
                            selected = false,
                            onClick = {
                                if (Build.VERSION.SDK_INT >= 33 &&
                                    ContextCompat.checkSelfPermission(
                                        context,
                                        Manifest.permission.POST_NOTIFICATIONS,
                                    ) != PackageManager.PERMISSION_GRANTED
                                ) {
                                    pendingDays = days
                                    notificationLauncher.launch(
                                        Manifest.permission.POST_NOTIFICATIONS
                                    )
                                } else {
                                    onPick(days)
                                }
                            },
                            label = { Text("$days days") },
                        )
                    }
                }
                Text(
                    "A notification on this phone, plus a due reminder " +
                        "in My Orders. No account or server involved.",
                    color = CityMuted,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        },
        confirmButton = {},
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("Cancel") }
        },
    )
}
