package com.citypharmacy.customer.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.LocalOffer
import androidx.compose.material.icons.filled.Remove
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.citypharmacy.customer.model.DealText
import com.citypharmacy.customer.model.DealsEngine
import com.citypharmacy.customer.model.MrpText
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.QuantitySelection
import com.citypharmacy.customer.model.SearchLogic
import com.citypharmacy.customer.model.formatRs

/**
 * Phase 2 product detail (DVAGO pattern, City data): big image, name,
 * generic (formulation), brand, category, pack, unit/pack prices,
 * Available / Not Available only — stock quantity is never shown.
 * Narcotics carry the Prescription-required pill; every other medicine
 * orders without one (Malik policy). Quantity defaults to UNIT.
 */
@Composable
fun ProductDetailScreen(state: UiState, viewModel: AppViewModel) {
    val product = state.selectedProduct
    if (product == null) {
        // Scrollable Centered: pull-to-refresh can bring the
        // medicine back if it was only missing from a stale load.
        Centered {
            EmptyStateCard(
                title = "Medicine not found",
                body = "It may have been removed from the catalogue. Please browse again.",
                action = "Browse medicines",
                onAction = { viewModel.openCategory("All") },
            )
        }
        return
    }

    val initial = remember(product.id, state.cart) {
        QuantitySelection.initial(state.cart, product)
    }
    var option by remember(product.id) { mutableStateOf(initial?.first) }
    var qty by remember(product.id) { mutableStateOf(initial?.second ?: 1) }
    val existing = QuantitySelection.existingLine(state.cart, product)
    val options = product.sellOptions.sortedBy { if (it.kind == "unit") 0 else 1 }
    // After a pull-to-refresh the product is a fresh object: keep the
    // customer's chosen kind/quantity, but price it from the fresh
    // sell options, never the stale option captured before the pull.
    val effectiveOption = options.firstOrNull { it.kind == option?.kind }
        ?: option
    val related = SearchLogic.related(product, state.catalogue.products)

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState())
            .padding(horizontal = CityDimens.screenPadding, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Big image / honest name placeholder — never a guessed pack.
        ProductImage(
            product,
            modifier = Modifier.fillMaxWidth().height(240.dp),
            cornerRadius = 20.dp,
            initialFontSize = 72.sp,
        )

        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(product.name, style = MaterialTheme.typography.headlineSmall)
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                AvailabilityBadge(product.available)
                if (product.requiresPrescription) {
                    Surface(color = CityGoldSoft, shape = RoundedCornerShape(50)) {
                        Text(
                            "Prescription required",
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                            fontSize = 12.sp, color = CityGold,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                }
            }
        }

        // MRP = our sale price (Malik): pack AND unit both listed,
        // no strike-through and no invented discount.
        val mrpLines = MrpText.lines(product)
        if (mrpLines.isNotEmpty()) {
            Surface(
                color = Color.White, shape = RoundedCornerShape(16.dp),
                modifier = Modifier.fillMaxWidth()
                    .border(1.dp, CityBorder, RoundedCornerShape(16.dp)),
            ) {
                Column(
                    Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    mrpLines.forEach { line ->
                        Text(
                            line,
                            fontWeight = FontWeight.ExtraBold,
                            color = CityGreen,
                            fontSize = 18.sp,
                        )
                    }
                    product.packUnits?.let { units ->
                        Text(
                            "1 pack = $units units",
                            color = CityMuted,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
            }
        }

        // Applicable live deals for this medicine.
        DealsEngine.dealsForProduct(
            state.catalogue.deals, product.id, System.currentTimeMillis(),
        ).forEach { deal ->
            val progress = DealsEngine.progress(
                deal, state.cart, System.currentTimeMillis(),
            )
            val hint = DealText.progressHint(
                progress, state.catalogue.productsById,
            )
            Surface(
                color = CityGoldSoft, shape = RoundedCornerShape(16.dp),
                modifier = Modifier.fillMaxWidth()
                    .clickable { viewModel.go(Screen.DEALS) },
            ) {
                Row(
                    Modifier.padding(14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(
                        Icons.Filled.LocalOffer,
                        contentDescription = null,
                        tint = CityGold,
                    )
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            deal.title,
                            fontWeight = FontWeight.ExtraBold,
                            color = CityGold,
                        )
                        Text(
                            DealText.terms(deal, state.catalogue.productsById),
                            style = MaterialTheme.typography.bodySmall,
                            color = CityHeading,
                        )
                        if (hint.isNotBlank()) {
                            Text(
                                hint,
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.Bold,
                                color = CityGold,
                            )
                        }
                        val validity = DealText.validity(deal)
                        if (validity.isNotBlank()) {
                            Text(
                                validity,
                                style = MaterialTheme.typography.bodySmall,
                                color = CityMuted,
                            )
                        }
                    }
                }
            }
        }

        // Facts we actually publish.
        Surface(
            color = CityMint, shape = RoundedCornerShape(16.dp),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(
                Modifier.padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                DetailRow("Generic", product.formulation)
                DetailRow("Brand", product.brand)
                DetailRow("Category", product.category)
                DetailRow("Pack", product.packLabel)
                if (product.requiresPrescription) {
                    Text(
                        "This is a narcotic medicine. A prescription is " +
                            "required and our pharmacist will check it " +
                            "before dispensing.",
                        color = CityGold,
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.Bold,
                    )
                }
            }
        }

        if (options.isEmpty()) {
            Text(
                "Price at counter — please ask our pharmacist.",
                color = CityMuted,
                style = MaterialTheme.typography.bodyMedium,
            )
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Choose quantity type", style = MaterialTheme.typography.titleSmall)
                options.forEach { opt ->
                    val selected = option?.kind == opt.kind
                    Surface(
                        color = if (selected) CityGreenSoft else Color.White,
                        shape = RoundedCornerShape(16.dp),
                        modifier = Modifier.fillMaxWidth()
                            .border(
                                width = if (selected) 2.dp else 1.dp,
                                color = if (selected) CityGreen else CityBorder,
                                shape = RoundedCornerShape(16.dp),
                            )
                            .clickable { option = opt },
                    ) {
                        Row(
                            Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(
                                selected = selected,
                                onClick = { option = opt },
                            )
                            Column(Modifier.weight(1f)) {
                                Text(
                                    if (opt.kind == "unit") "Unit" else "Pack",
                                    fontWeight = FontWeight.Bold,
                                )
                                Text(
                                    opt.label, color = CityMuted,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                            Text(
                                formatRs(opt.price),
                                fontWeight = FontWeight.ExtraBold,
                                color = CityGreen, fontSize = 17.sp,
                            )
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
                    effectiveOption?.let {
                        Text(
                            "${formatRs(it.price)} × $qty",
                            color = CityMuted,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
                Surface(color = CityMint, shape = RoundedCornerShape(50)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        IconButton(
                            onClick = { qty = QuantitySelection.clampQty(qty - 1) },
                            enabled = qty > 1,
                        ) {
                            Icon(Icons.Filled.Remove, contentDescription = "Decrease quantity")
                        }
                        Text(
                            "$qty",
                            fontWeight = FontWeight.ExtraBold, fontSize = 20.sp,
                            modifier = Modifier.widthIn(min = 40.dp),
                            textAlign = TextAlign.Center,
                        )
                        IconButton(
                            onClick = { qty = QuantitySelection.clampQty(qty + 1) },
                            enabled = qty < QuantitySelection.MAX_QTY,
                        ) {
                            Icon(Icons.Filled.Add, contentDescription = "Increase quantity")
                        }
                    }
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

            Button(
                onClick = {
                    effectiveOption?.let {
                        viewModel.setCartQuantity(
                            product, it, qty, existing?.option?.kind,
                        )
                    }
                },
                enabled = product.available && effectiveOption != null,
                modifier = Modifier.fillMaxWidth().height(54.dp),
                colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
                shape = RoundedCornerShape(16.dp),
            ) {
                Text(
                    when {
                        !product.available -> "NOT AVAILABLE"
                        existing != null -> "UPDATE CART" +
                            (effectiveOption?.let {
                                " · ${formatRs(QuantitySelection.lineTotal(it, qty))}"
                            } ?: "")
                        else -> "ADD TO CART" +
                            (effectiveOption?.let {
                                " · ${formatRs(QuantitySelection.lineTotal(it, qty))}"
                            } ?: "")
                    },
                    fontWeight = FontWeight.ExtraBold,
                )
            }
        }

        if (related.isNotEmpty()) {
            Spacer(Modifier.height(2.dp))
            Text("Related medicines", style = MaterialTheme.typography.titleMedium)
            LazyRow(
                contentPadding = PaddingValues(end = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                items(related, key = { it.id }) { rel ->
                    val inCart = QuantitySelection.existingLine(state.cart, rel)
                    Box(Modifier.width(268.dp)) {
                        ProductCard(
                            rel,
                            inCartQty = inCart?.qty ?: 0,
                            inCartKind = inCart?.option?.kind,
                            dealBadge = state.activeDeals
                                .firstOrNull { rel.id in it.productIds }
                                ?.let { DealText.badge(it) },
                            onOpen = { viewModel.openProduct(rel.id) },
                        ) {
                            viewModel.openProduct(rel.id)
                        }
                    }
                }
            }
        }
        Spacer(Modifier.height(10.dp))
    }
}

@Composable
private fun DetailRow(label: String, value: String) {
    if (value.isBlank()) return
    Row(Modifier.fillMaxWidth()) {
        Text(
            label,
            color = CityMuted,
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.width(90.dp),
        )
        Text(
            value,
            fontWeight = FontWeight.Bold,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.weight(1f),
        )
    }
}
