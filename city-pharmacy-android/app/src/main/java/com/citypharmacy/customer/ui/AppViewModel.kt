package com.citypharmacy.customer.ui

import android.app.Application
import android.content.Context
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.citypharmacy.customer.data.CityPharmacyRepository
import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.Catalogue
import com.citypharmacy.customer.model.CustomerDetails
import com.citypharmacy.customer.model.Fulfilment
import com.citypharmacy.customer.model.OrderStatus
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.SellOption
import com.google.firebase.firestore.ListenerRegistration
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID

enum class Screen { PRODUCTS, CART, CHECKOUT, STATUS }

data class UiState(
    val loading: Boolean = true,
    val error: String? = null,
    val catalogue: Catalogue = Catalogue(),
    val query: String = "",
    val category: String = "All",
    val cart: List<CartLine> = emptyList(),
    val screen: Screen = Screen.PRODUCTS,
    val submitting: Boolean = false,
    val submitError: String? = null,
    val lastOrderKey: String? = null,
    val orderStatus: OrderStatus? = null,
) {
    val cartCount: Int get() = cart.sumOf { it.qty }
    val cartTotal: Double get() = cart.sumOf { it.lineTotal }
    val cartHasNarcotic: Boolean get() = cart.any { it.product.requiresPrescription }
    val categories: List<String>
        get() = listOf("All") + catalogue.products.map { it.category }
            .filter { it.isNotBlank() }.distinct().sorted()
    val visibleProducts: List<Product>
        get() {
            val q = query.trim().lowercase()
            return catalogue.products.filter { p ->
                (category == "All" || p.category == category) &&
                    (q.isEmpty() || listOf(p.name, p.formulation, p.brand, p.category)
                        .any { it.lowercase().contains(q) })
            }
        }
}

class AppViewModel(app: Application) : AndroidViewModel(app) {

    private val prefs = app.getSharedPreferences("city_pharmacy", Context.MODE_PRIVATE)
    private var repo: CityPharmacyRepository? = null
    private var statusListener: ListenerRegistration? = null

    private val _state = MutableStateFlow(
        UiState(lastOrderKey = prefs.getString(KEY_LAST_ORDER, null))
    )
    val state: StateFlow<UiState> = _state.asStateFlow()

    /** Called once Firebase is confirmed configured (see MainActivity). */
    fun start() {
        if (repo != null) return
        repo = CityPharmacyRepository()
        loadCatalogue()
        _state.value.lastOrderKey?.let { listenStatus(it) }
    }

    fun loadCatalogue() {
        val repository = repo ?: return
        _state.update { it.copy(loading = true, error = null) }
        viewModelScope.launch {
            runCatching { repository.loadCatalogue() }
                .onSuccess { catalogue ->
                    _state.update { it.copy(loading = false, catalogue = catalogue) }
                }
                .onFailure { e ->
                    _state.update {
                        it.copy(
                            loading = false,
                            error = "Could not load medicines. Check your internet and try again." +
                                (e.message?.let { m -> "\n($m)" } ?: "")
                        )
                    }
                }
        }
    }

    fun setQuery(query: String) = _state.update { it.copy(query = query) }
    fun setCategory(category: String) = _state.update { it.copy(category = category) }
    fun go(screen: Screen) = _state.update { it.copy(screen = screen, submitError = null) }

    fun addToCart(product: Product, option: SellOption) {
        if (!product.available) return
        _state.update { s ->
            val existing = s.cart.find { it.product.id == product.id && it.option.kind == option.kind }
            val cart = if (existing == null) {
                s.cart + CartLine(product, option, 1)
            } else {
                s.cart.map { if (it.key == existing.key) it.copy(qty = it.qty + 1) else it }
            }
            s.copy(cart = cart)
        }
    }

    fun setQty(line: CartLine, qty: Int) {
        _state.update { s ->
            s.copy(
                cart = if (qty <= 0) s.cart.filterNot { it.key == line.key }
                else s.cart.map { if (it.key == line.key) it.copy(qty = qty) else it }
            )
        }
    }

    fun submitOrder(
        customer: CustomerDetails,
        fulfilment: Fulfilment,
        prescriptionRefs: List<String>,
    ) {
        val repository = repo ?: return
        val s = _state.value
        if (s.cart.isEmpty() || s.submitting) return
        // One key per checkout attempt: a retry after failure reuses the
        // SAME key, so the desktop can never receive the order twice.
        val key = prefs.getString(KEY_PENDING_ORDER, null)
            ?: UUID.randomUUID().toString().also {
                prefs.edit().putString(KEY_PENDING_ORDER, it).apply()
            }
        _state.update { it.copy(submitting = true, submitError = null) }
        viewModelScope.launch {
            runCatching {
                repository.submitOrder(customer, fulfilment, s.cart, prescriptionRefs, key)
            }.onSuccess { submittedKey ->
                prefs.edit()
                    .remove(KEY_PENDING_ORDER)
                    .putString(KEY_LAST_ORDER, submittedKey)
                    .apply()
                _state.update {
                    it.copy(
                        submitting = false,
                        cart = emptyList(),
                        lastOrderKey = submittedKey,
                        orderStatus = OrderStatus(submittedKey, status = "pending"),
                        screen = Screen.STATUS,
                    )
                }
                listenStatus(submittedKey)
            }.onFailure { e ->
                _state.update {
                    it.copy(
                        submitting = false,
                        submitError = "Order could not be sent. Check your internet and tap Place order again — " +
                            "it will not be duplicated." + (e.message?.let { m -> "\n($m)" } ?: "")
                    )
                }
            }
        }
    }

    private fun listenStatus(key: String) {
        val repository = repo ?: return
        statusListener?.remove()
        statusListener = repository.listenOrderStatus(
            idempotencyKey = key,
            onStatus = { status -> _state.update { it.copy(orderStatus = status) } },
            onError = { /* keep last known status; listener retries itself */ },
        )
    }

    override fun onCleared() {
        statusListener?.remove()
        super.onCleared()
    }

    companion object {
        private const val KEY_LAST_ORDER = "last_order_key"
        private const val KEY_PENDING_ORDER = "pending_order_key"
    }
}
