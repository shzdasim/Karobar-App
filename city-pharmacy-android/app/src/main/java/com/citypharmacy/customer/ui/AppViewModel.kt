package com.citypharmacy.customer.ui

import android.app.Application
import android.content.Context
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.citypharmacy.customer.data.AuthProblem
import com.citypharmacy.customer.data.AuthRepository
import com.citypharmacy.customer.data.CityPharmacyRepository
import com.citypharmacy.customer.data.PickedPrescriptionFile
import com.citypharmacy.customer.data.PrescriptionFileRules
import com.citypharmacy.customer.data.PrescriptionUploadException
import com.citypharmacy.customer.data.PrescriptionUploadHandle
import com.citypharmacy.customer.data.OrderNotifier
import com.citypharmacy.customer.data.RefillScheduler
import com.citypharmacy.customer.data.inspectPrescriptionFile
import com.citypharmacy.customer.model.AuthValidation
import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.CustomerAccount
import com.citypharmacy.customer.model.Catalogue
import com.citypharmacy.customer.model.CartPricing
import com.citypharmacy.customer.model.CustomerDetails
import com.citypharmacy.customer.model.Deal
import com.citypharmacy.customer.model.DealKind
import com.citypharmacy.customer.model.DealsEngine
import com.citypharmacy.customer.model.Fulfilment
import com.citypharmacy.customer.model.OrderStatus
import com.citypharmacy.customer.model.PrescriptionAttachment
import com.citypharmacy.customer.model.PrescriptionFileMetadata
import com.citypharmacy.customer.model.PrescriptionUploadState
import com.citypharmacy.customer.model.OtpPurpose
import com.citypharmacy.customer.model.OtpRequestUpdate
import com.citypharmacy.customer.model.OtpStatus
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.InfoPage
import com.citypharmacy.customer.model.MerchandisingParser
import com.citypharmacy.customer.model.PullRefreshLogic
import com.citypharmacy.customer.model.QuantitySelection
import com.citypharmacy.customer.model.RefreshTarget
import com.citypharmacy.customer.model.SearchLogic
import com.citypharmacy.customer.model.SortOption
import com.citypharmacy.customer.model.ShellLogic
import com.citypharmacy.customer.model.WhatsAppOtp
import com.citypharmacy.customer.model.AddressBook
import com.citypharmacy.customer.model.CartPersistence
import com.citypharmacy.customer.model.Coupon
import com.citypharmacy.customer.model.CustomerReceived
import com.citypharmacy.customer.model.OrderNotifications
import com.citypharmacy.customer.model.OrderStage
import com.citypharmacy.customer.model.OrderStages
import com.citypharmacy.customer.model.DeliveryPricing
import com.citypharmacy.customer.model.DeliveryQuote
import com.citypharmacy.customer.model.GoogleReview
import com.citypharmacy.customer.model.LocalCodec
import com.citypharmacy.customer.model.OrderHistory
import com.citypharmacy.customer.model.PlacedOrder
import com.citypharmacy.customer.model.PlacedOrderLine
import com.citypharmacy.customer.model.PrescriptionGate
import com.citypharmacy.customer.model.RefillReminder
import com.citypharmacy.customer.model.RefillReminders
import com.citypharmacy.customer.model.SavedAddress
import com.citypharmacy.customer.model.SellOption
import com.google.firebase.firestore.ListenerRegistration
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.time.Instant
import java.util.UUID

enum class Screen {
    HOME, DEALS, PRODUCTS, PRODUCT_DETAIL, CART, CHECKOUT, PRESCRIPTION,
    STATUS, ORDERS, ADDRESSES, ACCOUNT, INFO, FAVOURITES, AUTH,
}

enum class AuthStep { REGISTER, LOGIN, OTP, RESET_OTP, DONE }

data class UiState(
    val loading: Boolean = true,
    val error: String? = null,
    val catalogue: Catalogue = Catalogue(),
    val query: String = "",
    val category: String = "All",
    /** Phase 2: brand filter, sort, persisted recents, open detail. */
    val brand: String = "All",
    val sort: SortOption = SortOption.RELEVANCE,
    val recentSearches: List<String> = emptyList(),
    val selectedProductId: String? = null,
    val detailReturn: Screen = Screen.PRODUCTS,
    val cart: List<CartLine> = emptyList(),
    // ---- Phase 3-5 local state (this phone only) ----
    val fulfilment: Fulfilment = Fulfilment.DELIVERY,
    val savedAddresses: List<SavedAddress> = emptyList(),
    val placedOrders: List<PlacedOrder> = emptyList(),
    val orderStatuses: Map<String, OrderStatus> = emptyMap(),
    val selectedOrderKey: String? = null,
    val refillReminders: List<RefillReminder> = emptyList(),
    /** Saved doctor / patient names for checkout prefill (this phone). */
    val savedDoctorName: String = "",
    val savedPatientName: String = "",
    /** Legacy saved references (pre-2026-12-21); no longer shown. */
    val savedPrescriptionRefs: List<String> = emptyList(),
    val reviewPromptedKeys: Set<String> = emptySet(),
    /** One-line confirmation (reorder, reminder set…), dismissible. */
    val notice: String? = null,
    val screen: Screen = Screen.HOME,
    /** First-launch onboarding shown once, then persisted (Phase 1). */
    val onboardingSeen: Boolean = true,
    /** Drawer info page currently open (Screen.INFO). */
    val infoPage: InfoPage = InfoPage.OUR_SHOP,
    /** Where to return after login / guest browsing (auth gate). */
    val authReturn: Screen = Screen.HOME,
    val submitting: Boolean = false,
    val submitError: String? = null,
    val lastOrderKey: String? = null,
    val orderStatus: OrderStatus? = null,
    /** Pull-to-refresh in flight on the current screen (spinner). */
    val refreshing: Boolean = false,
    /** Last pull-to-refresh failure; old data stays on screen. */
    val refreshError: String? = null,
    /** Orders whose Mark as Received write is in flight. */
    val receivedMarkingKeys: Set<String> = emptySet(),
    val prescriptionAttachments: List<PrescriptionAttachment> = emptyList(),
    val prescriptionError: String? = null,
    /** Order key whose rejected prescription is being re-uploaded. */
    val reuploadOrderKey: String? = null,
    val reuploadSubmitting: Boolean = false,
    // ---- account (register first, then login; WhatsApp-OTP-verified) ----
    val authReady: Boolean = false,
    val account: CustomerAccount? = null,
    val authStep: AuthStep = AuthStep.REGISTER,
    val authBusy: Boolean = false,
    val authError: String? = null,
    val authNotice: String? = null,
    val pendingPhone: String = "",
    /** When the current WhatsApp OTP request was created (cooldown/waiting). */
    val otpRequestedAt: Long = 0L,
    /** Latest status of the own customer_otp_requests doc; null = none yet. */
    val otpStatus: OtpStatus? = null,
    /** customer_message from the shop PC (offline failure, wrong code…). */
    val otpCustomerMessage: String? = null,
    val otpAttemptsLeft: Int? = null,
) {
    val isRegistered: Boolean get() = account != null && account.phoneVerified
    val cartCount: Int get() = cart.sumOf { it.qty }
    /** Deals live right now (expired / upcoming ones are hidden). */
    val activeDeals: List<Deal>
        get() = DealsEngine.activeDeals(catalogue.deals, System.currentTimeMillis())
    /** Cart priced with deals mirrored (free lines + bundle discount). */
    val pricing: CartPricing
        get() = DealsEngine.price(
            cart, catalogue.deals, catalogue.productsById,
            System.currentTimeMillis(),
        )
    /** What the customer pays for the medicines (after bundle discount). */
    val cartTotal: Double get() = pricing.total
    val cartHasNarcotic: Boolean get() = cart.any { it.product.requiresPrescription }
    /** Paid OR free-deal narcotic — both need the Rx gate. */
    val requiresPrescription: Boolean
        get() = PrescriptionGate.requiresPrescription(cart, pricing)
    val prescriptionWarning: String?
        get() = PrescriptionGate.warning(cart, pricing)
    /** Honest fee/free-delivery/minimum quote from published profile. */
    val deliveryQuote: DeliveryQuote
        get() = DeliveryPricing.quote(cartTotal, fulfilment, catalogue.profile)
    val defaultAddress: SavedAddress?
        get() = savedAddresses.firstOrNull { it.isDefault } ?: savedAddresses.firstOrNull()
    val selectedOrder: PlacedOrder?
        get() = placedOrders.firstOrNull { it.key == (selectedOrderKey ?: lastOrderKey) }
    fun statusFor(key: String): OrderStatus? = orderStatuses[key]
    fun shouldPromptReview(status: OrderStatus?): Boolean =
        GoogleReview.shouldPrompt(status, catalogue.profile, reviewPromptedKeys)
    /** Metadata of fully uploaded files — exactly what the order carries. */
    val uploadedPrescriptionFiles: List<PrescriptionFileMetadata>
        get() = prescriptionAttachments.mapNotNull {
            if (it.state == PrescriptionUploadState.UPLOADED) it.metadata else null
        }
    val hasUnfinishedPrescriptionUploads: Boolean
        get() = prescriptionAttachments.any { it.state != PrescriptionUploadState.UPLOADED }
    /** Real categories only, published category_order first. */
    val realCategories: List<String>
        get() = MerchandisingParser.orderedCategories(
            catalogue.products.map { it.category }.filter { it.isNotBlank() },
            catalogue.profile.merchandising.categoryOrder,
        )
    val categories: List<String>
        get() = listOf("All") + realCategories
    val visibleProducts: List<Product>
        get() = SearchLogic.filter(catalogue.products, query, category, brand, sort)
    /** Brand filter options inside the current category. */
    val brands: List<String>
        get() = SearchLogic.brands(catalogue.products, category)
    val suggestions: List<Product>
        get() = SearchLogic.suggestions(catalogue.products, query)
    val selectedProduct: Product?
        get() = catalogue.products.firstOrNull { it.id == selectedProductId }
}

class AppViewModel(app: Application) : AndroidViewModel(app) {

    private val appContext: Context = app.applicationContext
    private val prefs = app.getSharedPreferences("city_pharmacy", Context.MODE_PRIVATE)
    private var repo: CityPharmacyRepository? = null
    private var authRepo: AuthRepository? = null
    private var otpRequestId: String? = null
    private var otpListener: ListenerRegistration? = null
    private var otpPurpose: OtpPurpose = OtpPurpose.REGISTER
    private var otpAttemptInFlight: Boolean = false
    private var otpVerifiedHandledFor: String? = null
    private var otpAttemptTimeoutJob: Job? = null
    private var pendingResetPassword: String = ""
    private var pendingResetToken: String? = null
    private var pendingName: String = ""
    private var pendingEmail: String = ""
    private var statusListener: ListenerRegistration? = null
    private val statusListeners = mutableMapOf<String, ListenerRegistration>()
    /**
     * Last canonical stage observed per order (persisted), the dedup
     * key for listener-driven local notifications. Seeded with
     * OrderStages.PLACED_BASELINE when this phone places an order.
     */
    private val lastStageByOrder: MutableMap<String, String> =
        LocalCodec.decode(prefs.getString(KEY_ORDER_STAGES, null))
            .mapNotNull { fields ->
                val key = fields.getOrNull(0)?.takeIf { it.isNotBlank() }
                val stage = fields.getOrNull(1)?.takeIf { it.isNotBlank() }
                if (key != null && stage != null) key to stage else null
            }.toMap().toMutableMap()
    private val uploadTasks = mutableMapOf<String, PrescriptionUploadHandle>()
    private val uploadJobs = mutableMapOf<String, Job>()

    private val _state = MutableStateFlow(
        UiState(
            lastOrderKey = prefs.getString(KEY_LAST_ORDER, null),
            selectedOrderKey = prefs.getString(KEY_LAST_ORDER, null),
            fulfilment = if (prefs.getString(KEY_FULFILMENT, null) == "pickup") {
                Fulfilment.PICKUP
            } else {
                Fulfilment.DELIVERY
            },
            savedAddresses = AddressBook.decode(prefs.getString(KEY_ADDRESSES, null)),
            placedOrders = OrderHistory.decode(prefs.getString(KEY_PLACED_ORDERS, null)),
            refillReminders = RefillReminders.decode(
                prefs.getString(RefillScheduler.KEY_REMINDERS, null)
            ),
            savedDoctorName = prefs.getString(KEY_RX_DOCTOR, "") ?: "",
            savedPatientName = prefs.getString(KEY_RX_PATIENT, "") ?: "",
            savedPrescriptionRefs = LocalCodec.decodeStrings(
                prefs.getString(KEY_RX_REFS, null)
            ),
            reviewPromptedKeys = LocalCodec.decodeStrings(
                prefs.getString(KEY_REVIEW_PROMPTED, null)
            ).toSet(),
            onboardingSeen = prefs.getBoolean(KEY_ONBOARDING_SEEN, false),
            recentSearches = SearchLogic.decodeRecents(
                prefs.getString(KEY_RECENT_SEARCHES, null)
            ),
        )
    )
    val state: StateFlow<UiState> = _state.asStateFlow()

    /** Called once Firebase is confirmed configured (see MainActivity). */
    fun start() {
        if (repo != null) return
        repo = CityPharmacyRepository(context = appContext)
        authRepo = AuthRepository()
        viewModelScope.launch {
            // Anonymous bootstrap first: registration links credentials
            // onto this uid, preserving any earlier orders/uploads.
            runCatching { authRepo?.ensureAnonymous() }
            val account = authRepo?.currentAccount(refreshClaims = true)
            _state.update {
                it.copy(
                    authReady = true,
                    account = account,
                    authStep = when {
                        account != null && account.phoneVerified -> AuthStep.DONE
                        account != null -> AuthStep.OTP
                        else -> AuthStep.REGISTER
                    },
                    pendingPhone = account?.phoneE164 ?: "",
                )
            }
            // Guest browsing (Malik, Phase 1): catalogue loads for
            // everyone; login+WhatsApp OTP gates checkout / prescription
            // upload / account actions only. An unverified account is
            // NOT trapped on the OTP screen — the gate resumes it later.
            loadCatalogue()
            if (account != null && account.phoneVerified) {
                hydrateProfile()
                listenAllPlacedOrders()
            }
        }
    }

    // ------------------------------------------------------------ account

    fun showRegister() {
        clearOtpRequest()
        _state.update {
            it.copy(authStep = AuthStep.REGISTER, authError = null, authNotice = null,
                pendingPhone = "", otpRequestedAt = 0L, otpStatus = null,
                otpCustomerMessage = null, otpAttemptsLeft = null)
        }
    }

    fun showLogin() {
        clearOtpRequest()
        _state.update {
            it.copy(authStep = AuthStep.LOGIN, authError = null, authNotice = null,
                pendingPhone = "", otpRequestedAt = 0L, otpStatus = null,
                otpCustomerMessage = null, otpAttemptsLeft = null)
        }
    }

    fun showReset() {
        clearOtpRequest()
        otpPurpose = OtpPurpose.RESET
        _state.update {
            it.copy(authStep = AuthStep.RESET_OTP, authError = null, authNotice = null,
                pendingPhone = "", otpRequestedAt = 0L, otpStatus = null,
                otpCustomerMessage = null, otpAttemptsLeft = null)
        }
    }

    fun cancelOtp() = showRegister()

    /** Drops the OTP doc listener and per-request secrets (memory only). */
    private fun clearOtpRequest() {
        otpListener?.remove()
        otpListener = null
        otpRequestId = null
        otpAttemptInFlight = false
        otpVerifiedHandledFor = null
        otpAttemptTimeoutJob?.cancel()
        otpAttemptTimeoutJob = null
        pendingResetPassword = ""
        pendingResetToken = null
    }

    fun register(
        name: String,
        phoneRaw: String,
        email: String,
        password: String,
        confirm: String,
    ) {
        val auth = authRepo ?: return
        val phone = AuthValidation.normalizePkMobile(phoneRaw)
        val problem = when {
            name.isBlank() -> "Please enter your name."
            phone == null -> "Please enter a valid Pakistani mobile number, e.g. 0300 1234567."
            !AuthValidation.isValidOptionalEmail(email) -> "That email does not look valid."
            password != confirm -> "Passwords do not match."
            else -> AuthValidation.passwordProblem(password)
        }
        if (problem != null || phone == null) {
            _state.update { it.copy(authError = problem) }
            return
        }
        pendingName = name.trim()
        pendingEmail = email.trim()
        _state.update { it.copy(authBusy = true, authError = null, authNotice = null) }
        viewModelScope.launch {
            runCatching { auth.registerWithPassword(phone, password) }
                .onSuccess {
                    _state.update { s ->
                        s.copy(authBusy = false, pendingPhone = phone, authStep = AuthStep.OTP)
                    }
                    // Password account exists; now request the WhatsApp code.
                    requestOtpInternal(phone, OtpPurpose.REGISTER)
                }
                .onFailure { e -> authFailed(e) }
        }
    }

    fun login(phoneRaw: String, password: String) {
        val auth = authRepo ?: return
        val phone = AuthValidation.normalizePkMobile(phoneRaw)
        if (phone == null) {
            _state.update {
                it.copy(authError = "Please enter a valid Pakistani mobile number, e.g. 0300 1234567.")
            }
            return
        }
        if (password.isEmpty()) {
            _state.update { it.copy(authError = "Please enter your password.") }
            return
        }
        _state.update { it.copy(authBusy = true, authError = null, authNotice = null) }
        viewModelScope.launch {
            runCatching { auth.loginWithPassword(phone, password) }
                .onSuccess { account ->
                    if (account.phoneVerified) {
                        onSignedIn(account)
                    } else {
                        // Registered but WhatsApp OTP never finished: verify now.
                        otpPurpose = OtpPurpose.REGISTER
                        _state.update { s ->
                            s.copy(
                                authBusy = false,
                                account = account,
                                pendingPhone = phone,
                                authStep = AuthStep.OTP,
                                authNotice = "Please verify your mobile number to continue.",
                                otpRequestedAt = 0L,
                                otpStatus = null,
                                otpCustomerMessage = null,
                                otpAttemptsLeft = null,
                            )
                        }
                    }
                }
                .onFailure { e -> authFailed(e) }
        }
    }

    /**
     * Sends (or re-sends) the WhatsApp code for the pending number.
     * Each send is a NEW customer_otp_requests doc; resend is blocked
     * for 60s after the previous request (UI shows the countdown).
     */
    fun resendOtp() {
        val phone = _state.value.pendingPhone
        if (phone.isBlank() || _state.value.authBusy) return
        if (WhatsAppOtp.resendCooldownSeconds(
                _state.value.otpRequestedAt, System.currentTimeMillis()
            ) > 0
        ) return
        requestOtpInternal(phone, otpPurpose)
    }

    /** Register verification: submit the typed code as attempt_hash. */
    fun verifyOtp(code: String) {
        if (!AuthValidation.isValidOtp(code)) {
            _state.update {
                it.copy(authError = "Please enter the 6-digit code sent on WhatsApp.")
            }
            return
        }
        submitOtpAttemptInternal(code)
    }

    fun sendResetOtp(phoneRaw: String) {
        val phone = AuthValidation.normalizePkMobile(phoneRaw)
        if (phone == null) {
            _state.update {
                it.copy(authError = "Please enter a valid Pakistani mobile number, e.g. 0300 1234567.")
            }
            return
        }
        requestOtpInternal(phone, OtpPurpose.RESET)
    }

    /**
     * Reset: the new password is held in memory only while the code
     * is checked on the request doc. When the shop marks it verified
     * with a reset_token, we sign in with that custom token, set the
     * password, then best-effort clear the token / mark consumed.
     */
    fun resetPassword(code: String, newPassword: String, confirm: String) {
        val problem = when {
            pendingResetToken == null && !AuthValidation.isValidOtp(code) ->
                "Please enter the 6-digit code sent on WhatsApp."
            newPassword != confirm -> "Passwords do not match."
            else -> AuthValidation.passwordProblem(newPassword)
        }
        if (problem != null) {
            _state.update { it.copy(authError = problem) }
            return
        }
        pendingResetPassword = newPassword
        val token = pendingResetToken
        if (token != null) {
            // Code already verified earlier; finish without resubmitting.
            val requestId = otpRequestId
            _state.update { it.copy(authBusy = true, authError = null) }
            viewModelScope.launch { completeReset(token, requestId) }
        } else {
            submitOtpAttemptInternal(code)
        }
    }

    fun logout() {
        val auth = authRepo ?: return
        clearOtpRequest()
        viewModelScope.launch {
            runCatching { auth.signOut() }
            statusListener?.remove()
            statusListener = null
            statusListeners.values.forEach { it.remove() }
            statusListeners.clear()
            // Local order history belongs to the signed-in customer:
            // clear it (and its alarms) so the next user of this phone
            // never sees it. Saved addresses stay — they are the
            // household's, and guests may keep them.
            _state.value.refillReminders.forEach {
                RefillScheduler.cancel(appContext, it)
            }
            prefs.edit().remove(KEY_LAST_ORDER).remove(KEY_PENDING_ORDER)
                .remove(KEY_CART).remove(KEY_PLACED_ORDERS)
                .remove(RefillScheduler.KEY_REMINDERS).remove(KEY_RX_REFS)
                .remove(KEY_RX_DOCTOR).remove(KEY_RX_PATIENT)
                .remove(KEY_REVIEW_PROMPTED).remove(KEY_ORDER_STAGES).apply()
            lastStageByOrder.clear()
            _state.update {
                it.copy(
                    account = null,
                    authStep = AuthStep.LOGIN,
                    authError = null,
                    authNotice = "Logged out.",
                    pendingPhone = "",
                    otpRequestedAt = 0L,
                    otpStatus = null,
                    otpCustomerMessage = null,
                    otpAttemptsLeft = null,
                    cart = emptyList(),
                    prescriptionAttachments = emptyList(),
                    lastOrderKey = null,
                    selectedOrderKey = null,
                    placedOrders = emptyList(),
                    orderStatuses = emptyMap(),
                    refillReminders = emptyList(),
                    savedDoctorName = "",
                    savedPatientName = "",
                    savedPrescriptionRefs = emptyList(),
                    reviewPromptedKeys = emptySet(),
                    orderStatus = null,
                    screen = Screen.HOME,
                    authReturn = Screen.HOME,
                )
            }
        }
    }

    // ---------------------------------------------------- WhatsApp OTP

    /**
     * Creates a customer_otp_requests doc {uid, phone_e164, purpose,
     * status: pending, created_at: serverTimestamp} and listens to
     * it. Reset first bootstraps an anonymous session (the customer
     * is logged out; rules need a signed-in uid to own the doc).
     */
    private fun requestOtpInternal(phone: String, purpose: OtpPurpose) {
        val auth = authRepo ?: return
        clearOtpRequest()
        otpPurpose = purpose
        _state.update {
            it.copy(
                authBusy = true,
                authError = null,
                authNotice = null,
                pendingPhone = phone,
                otpRequestedAt = System.currentTimeMillis(),
                otpStatus = OtpStatus.PENDING,
                otpCustomerMessage = null,
                otpAttemptsLeft = null,
            )
        }
        viewModelScope.launch {
            runCatching {
                if (purpose == OtpPurpose.RESET) auth.ensureAnonymous()
                auth.requestOtp(phone, purpose)
            }.onSuccess { requestId ->
                // Customer may have navigated away while creating.
                if (otpPurpose != purpose || _state.value.pendingPhone != phone) {
                    return@onSuccess
                }
                otpRequestId = requestId
                otpListener = auth.listenOtpRequest(
                    requestId = requestId,
                    onUpdate = { update -> onOtpRequestUpdate(update) },
                    onError = { message ->
                        if (otpRequestId == requestId) {
                            otpAttemptInFlight = false
                            _state.update {
                                it.copy(authBusy = false, authError = message)
                            }
                        }
                    },
                )
                _state.update { it.copy(authBusy = false) }
            }.onFailure { e ->
                // Doc never created: allow an immediate retry (no cooldown).
                _state.update {
                    it.copy(otpStatus = OtpStatus.FAILED, otpRequestedAt = 0L)
                }
                authFailed(e)
            }
        }
    }

    /** Shop PC answered on the request doc. */
    private fun onOtpRequestUpdate(update: OtpRequestUpdate) {
        if (update.requestId != otpRequestId) return
        val message = update.customerMessage
        when (update.status) {
            OtpStatus.PENDING -> _state.update {
                it.copy(
                    otpStatus = update.status,
                    otpCustomerMessage = message,
                    otpAttemptsLeft = update.attemptsLeft,
                )
            }
            OtpStatus.SENT, OtpStatus.WRONG -> {
                // Desktop stamps "wrong" (+ message/attempts_left) for
                // a bad code; a "sent" update carrying them while an
                // attempt is in flight is treated the same way.
                val attemptAnswered = otpAttemptInFlight &&
                    (update.status == OtpStatus.WRONG ||
                        update.attemptsLeft != null || message != null)
                if (attemptAnswered) {
                    // Wrong code: show the shop's message exactly;
                    // attempts left render under the status line.
                    otpAttemptInFlight = false
                    otpAttemptTimeoutJob?.cancel()
                    _state.update {
                        it.copy(
                            authBusy = false,
                            otpStatus = update.status,
                            otpCustomerMessage = message,
                            otpAttemptsLeft = update.attemptsLeft,
                            authError = message ?: wrongCodeMessage(update.attemptsLeft),
                            authNotice = null,
                        )
                    }
                } else {
                    _state.update {
                        it.copy(
                            authBusy = if (otpAttemptInFlight) it.authBusy else false,
                            otpStatus = update.status,
                            otpCustomerMessage = message,
                            otpAttemptsLeft = update.attemptsLeft,
                            authError = null,
                            authNotice = if (otpAttemptInFlight) it.authNotice else
                                "We sent a 6-digit code on WhatsApp to " +
                                    "${_state.value.pendingPhone}.",
                        )
                    }
                }
            }
            OtpStatus.FAILED, OtpStatus.EXPIRED, OtpStatus.LOCKED -> {
                otpAttemptInFlight = false
                otpAttemptTimeoutJob?.cancel()
                _state.update {
                    it.copy(
                        authBusy = false,
                        otpStatus = update.status,
                        otpCustomerMessage = message,
                        otpAttemptsLeft = update.attemptsLeft,
                        // Offline failure etc.: the shop's own words first.
                        authError = message ?: when (update.status) {
                            OtpStatus.FAILED ->
                                "City Pharmacy could not send the WhatsApp code. " +
                                    "The shop computer may be offline — " +
                                    "please try again in a while."
                            OtpStatus.EXPIRED ->
                                "This code has expired. " +
                                    "Please request a new code on WhatsApp."
                            else ->
                                "Too many wrong attempts. " +
                                    "Please request a new code on WhatsApp."
                        },
                        authNotice = null,
                    )
                }
            }
            OtpStatus.VERIFIED -> {
                otpAttemptInFlight = false
                otpAttemptTimeoutJob?.cancel()
                _state.update {
                    it.copy(
                        authBusy = true,
                        otpStatus = update.status,
                        otpCustomerMessage = message,
                        otpAttemptsLeft = update.attemptsLeft,
                        authError = null,
                        authNotice = "Code verified. One moment…",
                    )
                }
                handleOtpVerified(update)
            }
            OtpStatus.CONSUMED, OtpStatus.UNKNOWN -> _state.update {
                it.copy(
                    otpStatus = update.status,
                    otpCustomerMessage = message,
                    otpAttemptsLeft = update.attemptsLeft,
                )
            }
        }
    }

    private fun wrongCodeMessage(attemptsLeft: Int?): String = when {
        attemptsLeft == null -> "Wrong code. Please check the WhatsApp code and try again."
        attemptsLeft == 1 -> "Wrong code. 1 attempt left."
        attemptsLeft <= 0 -> "Wrong code. No attempts left — please request a new code."
        else -> "Wrong code. $attemptsLeft attempts left."
    }

    /** Submits attempt_hash = sha256hex(requestId + ":" + code) + attempt_at. */
    private fun submitOtpAttemptInternal(code: String) {
        val auth = authRepo ?: return
        val requestId = otpRequestId
        val status = _state.value.otpStatus
        val problem = when {
            requestId == null -> "Please request a code on WhatsApp first."
            status == OtpStatus.PENDING ->
                "Waiting for City Pharmacy to send the code on WhatsApp…"
            status != OtpStatus.SENT && status != OtpStatus.WRONG ->
                "Please request a new code on WhatsApp."
            else -> null
        }
        if (problem != null || requestId == null) {
            _state.update { it.copy(authError = problem) }
            return
        }
        otpAttemptInFlight = true
        _state.update { it.copy(authBusy = true, authError = null, authNotice = null) }
        viewModelScope.launch {
            runCatching { auth.submitOtpAttempt(requestId, code) }
                .onSuccess {
                    // If the shop never answers the attempt (went
                    // offline mid-check), stop spinning after 20s.
                    otpAttemptTimeoutJob?.cancel()
                    otpAttemptTimeoutJob = viewModelScope.launch {
                        delay(WhatsAppOtp.WAITING_FOR_SHOP_AFTER_MS)
                        if (otpAttemptInFlight && otpRequestId == requestId) {
                            otpAttemptInFlight = false
                            _state.update {
                                it.copy(
                                    authBusy = false,
                                    authError = "Still waiting for City Pharmacy to " +
                                        "check the code — the shop computer may be " +
                                        "offline. Please try again.",
                                )
                            }
                        }
                    }
                }
                .onFailure { e ->
                    otpAttemptInFlight = false
                    authFailed(e)
                }
        }
    }

    private fun handleOtpVerified(update: OtpRequestUpdate) {
        if (otpVerifiedHandledFor == update.requestId) return
        val auth = authRepo ?: return
        when (otpPurpose) {
            OtpPurpose.REGISTER -> {
                otpVerifiedHandledFor = update.requestId
                viewModelScope.launch {
                    // Shop set wa_phone_verified/wa_phone claims before
                    // marking verified; force-refresh the ID token to
                    // pick them up (retry briefly for claim lag).
                    var account: CustomerAccount? = null
                    for (attempt in 0 until 3) {
                        account = auth.currentAccount(refreshClaims = true)
                        if (account?.phoneVerified == true) break
                        if (attempt < 2) delay(1000)
                    }
                    val verified = account
                    if (verified != null && verified.phoneVerified) {
                        finishVerification(verified)
                    } else {
                        _state.update {
                            it.copy(
                                authBusy = false,
                                authError = update.customerMessage
                                    ?: "Your number is verified, but your account " +
                                        "has not updated yet. Please log in again " +
                                        "in a minute.",
                                authNotice = null,
                            )
                        }
                    }
                }
            }
            OtpPurpose.RESET -> {
                val token = update.resetToken
                if (token == null) {
                    // Verified, reset_token not in the doc yet — the
                    // next snapshot carries it.
                    _state.update {
                        it.copy(authNotice =
                            "Code verified. Waiting for City Pharmacy to finish…")
                    }
                    return
                }
                otpVerifiedHandledFor = update.requestId
                pendingResetToken = token
                if (pendingResetPassword.isBlank()) {
                    _state.update {
                        it.copy(
                            authBusy = false,
                            authNotice = "Mobile verified. Set your new password.",
                        )
                    }
                } else {
                    viewModelScope.launch {
                        completeReset(token, update.requestId)
                    }
                }
            }
        }
    }

    /**
     * reset_token -> signInWithCustomToken -> setNewPassword ->
     * clear reset_token (best effort; rules may refuse after the
     * uid changes — the shop expires it server-side).
     */
    private suspend fun completeReset(resetToken: String, requestId: String?) {
        val auth = authRepo ?: return
        val phone = _state.value.pendingPhone
        val newPassword = pendingResetPassword
        // Stop listening before the uid changes under us.
        otpListener?.remove()
        otpListener = null
        runCatching {
            auth.signInWithResetToken(resetToken)
            auth.setNewPassword(phone, newPassword)
            if (requestId != null) auth.consumeResetRequest(requestId)
            auth.currentAccount(refreshClaims = true)
        }.onSuccess { account ->
            pendingResetPassword = ""
            pendingResetToken = null
            if (account != null) {
                _state.update {
                    it.copy(authNotice = "Password changed. You are logged in.")
                }
                finishVerification(account)
            } else {
                clearOtpRequest()
                _state.update {
                    it.copy(
                        authBusy = false,
                        authStep = AuthStep.LOGIN,
                        pendingPhone = "",
                        otpRequestedAt = 0L,
                        otpStatus = null,
                        otpCustomerMessage = null,
                        otpAttemptsLeft = null,
                        authNotice = "Password changed. Please log in.",
                    )
                }
            }
        }.onFailure { e ->
            // Keep the token so tapping "Set new password" can retry
            // (e.g. password set failed after sign-in).
            authFailed(e)
        }
    }

    private suspend fun finishVerification(account: CustomerAccount) {
        val auth = authRepo
        val phone = account.phoneE164.ifBlank { _state.value.pendingPhone }
        if (auth != null && pendingName.isNotBlank()) {
            runCatching {
                auth.saveProfile(pendingName, phone, pendingEmail)
            }
        }
        clearOtpRequest()
        onSignedIn(account.copy(
            name = pendingName.ifBlank { account.name },
            email = pendingEmail.ifBlank { account.email },
            phoneE164 = phone,
        ))
    }

    private fun onSignedIn(account: CustomerAccount) {
        _state.update {
            it.copy(
                authBusy = false,
                authError = null,
                account = account,
                authStep = AuthStep.DONE,
                pendingPhone = "",
                otpRequestedAt = 0L,
                otpStatus = null,
                otpCustomerMessage = null,
                otpAttemptsLeft = null,
                // Return to whatever the auth gate interrupted
                // (checkout, prescription, account…), else HOME.
                screen = if (it.authReturn == Screen.AUTH) Screen.HOME else it.authReturn,
            )
        }
        hydrateProfile()
        if (_state.value.catalogue.products.isEmpty()) loadCatalogue()
        listenAllPlacedOrders()
    }

    private fun hydrateProfile() {
        viewModelScope.launch { hydrateProfileNow(fromServer = false) }
    }

    /**
     * Reads the saved profile doc into the account on screen.
     * Returns true when a profile was actually read (pull-to-refresh
     * uses this to tell a live read from an offline cache miss).
     */
    private suspend fun hydrateProfileNow(fromServer: Boolean): Boolean {
        val auth = authRepo ?: return false
        val profile = auth.loadProfile(fromServer) ?: return false
        _state.update { s ->
            val account = s.account ?: return@update s
            s.copy(
                account = account.copy(
                    name = (profile["name"] as? String)?.takeIf { it.isNotBlank() }
                        ?: account.name,
                    email = (profile["email"] as? String)?.takeIf { it.isNotBlank() }
                        ?: account.email,
                    phoneE164 = account.phoneE164.ifBlank {
                        (profile["phone_e164"] as? String) ?: ""
                    },
                )
            )
        }
        return true
    }

    private fun authFailed(e: Throwable) {
        _state.update {
            it.copy(
                authBusy = false,
                authError = (e as? AuthProblem)?.message
                    ?: "Something went wrong. Please try again.",
            )
        }
    }

    fun loadCatalogue() {
        val repository = repo ?: return
        _state.update { it.copy(loading = true, error = null) }
        viewModelScope.launch {
            runCatching { repository.loadCatalogue() }
                .onSuccess { catalogue -> applyCatalogue(catalogue) }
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

    /**
     * Swaps a freshly loaded catalogue under the current screen
     * without losing the customer's place or work: query, sort and
     * screen are untouched, category/brand survive unless the
     * pharmacy stopped publishing them, and the cart keeps every
     * line and quantity at the fresh prices (see
     * [PullRefreshLogic.reconcileCart]). On the very first load an
     * empty cart is restored from local storage instead (Phase 3:
     * cart survives restart; unavailable/vanished lines drop there,
     * because that cart was never reviewed this session).
     */
    private fun applyCatalogue(catalogue: Catalogue) {
        _state.update { state ->
            val cart = if (state.cart.isEmpty()) {
                CartPersistence.restore(
                    prefs.getString(KEY_CART, null),
                    catalogue.productsById,
                )
            } else {
                PullRefreshLogic.reconcileCart(state.cart, catalogue)
            }
            if (cart != state.cart) persistCart(cart)
            val categories = listOf("All") + MerchandisingParser.orderedCategories(
                catalogue.products.map { it.category }
                    .filter { it.isNotBlank() },
                catalogue.profile.merchandising.categoryOrder,
            )
            val category = PullRefreshLogic.reconcileCategory(
                state.category, categories,
            )
            val brand = PullRefreshLogic.reconcileBrand(
                state.brand,
                SearchLogic.brands(catalogue.products, category),
            )
            state.copy(
                loading = false,
                error = null,
                catalogue = catalogue,
                cart = cart,
                category = category,
                brand = brand,
            )
        }
    }

    fun setQuery(query: String) = _state.update { it.copy(query = query) }

    /** Search submitted (keyboard Search / recent / suggestion tap):
     *  remember it for the recent-searches row, persisted on device. */
    fun submitSearch(query: String = _state.value.query) {
        val recents = SearchLogic.addRecent(_state.value.recentSearches, query)
        prefs.edit().putString(
            KEY_RECENT_SEARCHES, SearchLogic.encodeRecents(recents)
        ).apply()
        _state.update { it.copy(query = query.trim(), recentSearches = recents) }
    }

    fun clearRecentSearches() {
        prefs.edit().remove(KEY_RECENT_SEARCHES).apply()
        _state.update { it.copy(recentSearches = emptyList()) }
    }

    fun setCategory(category: String) =
        _state.update { it.copy(category = category, brand = "All") }
    fun setBrand(brand: String) = _state.update { it.copy(brand = brand) }
    fun setSort(sort: SortOption) = _state.update { it.copy(sort = sort) }

    /** Open product detail; back returns to where the tap happened. */
    fun openProduct(productId: String) {
        val from = _state.value.screen
        _state.update {
            it.copy(
                selectedProductId = productId,
                detailReturn = if (from == Screen.PRODUCT_DETAIL) it.detailReturn else from,
                screen = Screen.PRODUCT_DETAIL,
                submitError = null,
            )
        }
    }

    fun closeProduct() =
        _state.update { it.copy(screen = it.detailReturn, submitError = null) }
    fun go(screen: Screen) {
        val s = _state.value
        if (ShellLogic.requiresLogin(screen.name) && !s.isRegistered) {
            requestAuth(screen)
            return
        }
        _state.update { it.copy(screen = screen, submitError = null) }
    }

    fun openInfo(page: InfoPage) =
        _state.update { it.copy(screen = Screen.INFO, infoPage = page, submitError = null) }

    fun openCategory(category: String) =
        _state.update {
            it.copy(
                category = category, brand = "All",
                screen = Screen.PRODUCTS, submitError = null,
            )
        }

    /**
     * Auth gate: remember where the customer was heading, then show
     * login/register (or resume WhatsApp OTP for an unverified account).
     * Cart and browsing state are untouched.
     */
    fun requestAuth(returnTo: Screen) {
        val s = _state.value
        if (s.isRegistered) {
            _state.update { it.copy(screen = returnTo, submitError = null) }
            return
        }
        _state.update {
            it.copy(
                screen = Screen.AUTH,
                authReturn = returnTo,
                authStep = when {
                    it.account != null && !it.account.phoneVerified -> AuthStep.OTP
                    it.authStep == AuthStep.DONE -> AuthStep.LOGIN
                    else -> it.authStep
                },
                pendingPhone = if (it.account != null && !it.account.phoneVerified) {
                    it.account.phoneE164
                } else {
                    it.pendingPhone
                },
                submitError = null,
            )
        }
    }

    /** "Browse as guest": leave auth without logging in. */
    fun browseAsGuest() {
        val target = ShellLogic.guestBrowseTarget(_state.value.authReturn.name)
        _state.update {
            it.copy(
                screen = Screen.valueOf(target),
                authError = null,
            )
        }
    }

    fun completeOnboarding() {
        prefs.edit().putBoolean(KEY_ONBOARDING_SEEN, true).apply()
        _state.update { it.copy(onboardingSeen = true) }
    }

    /** Every cart change is persisted so the cart survives restart. */
    private fun updateCart(cart: List<CartLine>) {
        persistCart(cart)
        _state.update { it.copy(cart = cart) }
    }

    private fun persistCart(cart: List<CartLine>) {
        prefs.edit().putString(KEY_CART, CartPersistence.encode(cart)).apply()
    }

    fun addToCart(product: Product, option: SellOption) {
        if (!product.available) return
        val s = _state.value
        val existing = s.cart.find { it.product.id == product.id && it.option.kind == option.kind }
        updateCart(
            if (existing == null) {
                s.cart + CartLine(product, option, 1)
            } else {
                s.cart.map {
                    if (it.key == existing.key) {
                        it.copy(qty = (it.qty + 1).coerceAtMost(CartPersistence.MAX_QTY))
                    } else {
                        it
                    }
                }
            }
        )
    }

    /**
     * Deals tab "Add to cart": adds the qualifying paid items only
     * (buy qty for buy-get, one of each bundle member). The free /
     * discounted part is earned in the cart and applied by the
     * server — it is never added as a paid line. Returns false when
     * nothing could be added (unavailable / not in catalogue).
     */
    fun addDealToCart(deal: Deal): Boolean {
        val byId = _state.value.catalogue.productsById
        val wanted: List<Pair<Product, SellOption>> = when (deal.kind) {
            DealKind.BUY_GET -> {
                val buy = deal.buy ?: return false
                val product = byId[buy.productId] ?: return false
                val option = dealOption(product, buy.kind) ?: return false
                List(buy.qty.coerceAtLeast(1)) { product to option }
            }
            DealKind.BUNDLE -> deal.bundleProductIds.distinct().mapNotNull { id ->
                val product = byId[id] ?: return@mapNotNull null
                dealOption(product, "")?.let { product to it }
            }
            null -> return false
        }
        val addable = wanted.filter { it.first.available }
        if (addable.isEmpty()) return false
        // Bundle only counts when every member can be added.
        if (deal.kind == DealKind.BUNDLE &&
            addable.size != deal.bundleProductIds.distinct().size
        ) {
            return false
        }
        addable.forEach { (product, option) -> addToCart(product, option) }
        return true
    }

    private fun dealOption(product: Product, kind: String): SellOption? =
        product.sellOptions.firstOrNull {
            kind.isNotBlank() && it.kind.equals(kind, ignoreCase = true)
        } ?: product.sellOptions.firstOrNull { it.kind == "unit" }
            ?: product.sellOptions.firstOrNull()

    /**
     * Quantity popup confirm: sets the chosen unit/pack quantity
     * (unit is the popup default). [editingKind] is the kind the
     * popup opened with, so switching unit<->pack moves the line
     * instead of duplicating it. qty <= 0 removes it.
     */
    fun setCartQuantity(
        product: Product,
        option: SellOption,
        qty: Int,
        editingKind: String? = null,
    ) {
        updateCart(
            QuantitySelection.apply(_state.value.cart, product, option, qty, editingKind)
        )
    }

    fun setQty(line: CartLine, qty: Int) {
        val cart = _state.value.cart
        updateCart(
            if (qty <= 0) cart.filterNot { it.key == line.key }
            else cart.map {
                if (it.key == line.key) {
                    it.copy(qty = qty.coerceAtMost(CartPersistence.MAX_QTY))
                } else {
                    it
                }
            }
        )
    }

    // ------------------------------------------- Phase 3-5 local state

    fun clearNotice() = _state.update { it.copy(notice = null) }

    /** Delivery/pickup choice is remembered across restarts. */
    fun setFulfilment(fulfilment: Fulfilment) {
        prefs.edit().putString(KEY_FULFILMENT, fulfilment.wire).apply()
        _state.update { it.copy(fulfilment = fulfilment) }
    }

    fun saveAddress(address: SavedAddress) {
        val withId = if (address.id.isBlank()) {
            address.copy(id = UUID.randomUUID().toString())
        } else {
            address
        }
        val addresses = AddressBook.upsert(_state.value.savedAddresses, withId)
        persistAddresses(addresses)
        _state.update {
            it.copy(savedAddresses = addresses, notice = "Address saved on this phone.")
        }
    }

    fun deleteAddress(id: String) {
        val addresses = AddressBook.delete(_state.value.savedAddresses, id)
        persistAddresses(addresses)
        _state.update { it.copy(savedAddresses = addresses) }
    }

    fun setDefaultAddress(id: String) {
        val addresses = AddressBook.setDefault(_state.value.savedAddresses, id)
        persistAddresses(addresses)
        _state.update { it.copy(savedAddresses = addresses) }
    }

    private fun persistAddresses(addresses: List<SavedAddress>) {
        prefs.edit().putString(KEY_ADDRESSES, AddressBook.encode(addresses)).apply()
    }

    fun savePrescriptionNames(doctorName: String, patientName: String) {
        val doctor = doctorName.trim()
        val patient = patientName.trim()
        if (doctor.isBlank() || patient.isBlank()) return
        prefs.edit().putString(KEY_RX_DOCTOR, doctor)
            .putString(KEY_RX_PATIENT, patient).apply()
        _state.update {
            it.copy(savedDoctorName = doctor, savedPatientName = patient)
        }
    }

    fun savePrescriptionRef(ref: String) {
        val clean = ref.trim()
        if (clean.isBlank()) return
        val refs = (listOf(clean) + _state.value.savedPrescriptionRefs)
            .distinct().take(10)
        prefs.edit().putString(KEY_RX_REFS, LocalCodec.encodeStrings(refs)).apply()
        _state.update { it.copy(savedPrescriptionRefs = refs) }
    }

    fun deletePrescriptionRef(ref: String) {
        val refs = _state.value.savedPrescriptionRefs.filterNot { it == ref }
        prefs.edit().putString(KEY_RX_REFS, LocalCodec.encodeStrings(refs)).apply()
        _state.update { it.copy(savedPrescriptionRefs = refs) }
    }

    /** Open one placed order's live status (My Orders tap). */
    fun openOrder(key: String) {
        _state.update {
            it.copy(
                selectedOrderKey = key,
                orderStatus = it.orderStatuses[key]
                    ?: OrderStatus(key, status = "placed"),
            )
        }
        listenStatus(key)
        go(Screen.STATUS)
    }

    /** Reorder: paid lines back into the cart at today's prices. */
    fun reorder(order: PlacedOrder) {
        val s = _state.value
        val result = OrderHistory.reorder(order, s.cart, s.catalogue.productsById)
        if (result.addedLines == 0) {
            _state.update {
                it.copy(
                    notice = "None of those medicines are available right now" +
                        if (result.skippedNames.isNotEmpty()) {
                            ": ${result.skippedNames.joinToString(", ")}."
                        } else {
                            "."
                        },
                )
            }
            return
        }
        updateCart(result.cart)
        _state.update {
            it.copy(
                notice = "Added ${result.addedLines} item" +
                    (if (result.addedLines == 1) "" else "s") +
                    " from your previous order to the cart." +
                    if (result.skippedNames.isNotEmpty()) {
                        " Not available now: ${result.skippedNames.joinToString(", ")}."
                    } else {
                        ""
                    },
            )
        }
        go(Screen.CART)
    }

    fun setRefillReminder(order: PlacedOrder, days: Int) {
        val reminder = RefillReminders.create(order, days, System.currentTimeMillis())
        val reminders = RefillReminders.upsert(_state.value.refillReminders, reminder)
        prefs.edit().putString(
            RefillScheduler.KEY_REMINDERS, RefillReminders.encode(reminders)
        ).apply()
        RefillScheduler.schedule(appContext, reminder)
        _state.update {
            it.copy(
                refillReminders = reminders,
                notice = "Refill reminder set for $days days. It will also " +
                    "show here in My Orders when due.",
            )
        }
    }

    fun deleteRefillReminder(orderKey: String) {
        _state.value.refillReminders.firstOrNull { it.orderKey == orderKey }
            ?.let { RefillScheduler.cancel(appContext, it) }
        val reminders = _state.value.refillReminders.filterNot { it.orderKey == orderKey }
        prefs.edit().putString(
            RefillScheduler.KEY_REMINDERS, RefillReminders.encode(reminders)
        ).apply()
        _state.update { it.copy(refillReminders = reminders) }
    }

    /** Review prompt is once per order, tap or dismiss alike. */
    fun markReviewPrompted(key: String) {
        val keys = _state.value.reviewPromptedKeys + key
        prefs.edit().putString(
            KEY_REVIEW_PROMPTED, LocalCodec.encodeStrings(keys.toList())
        ).apply()
        _state.update { it.copy(reviewPromptedKeys = keys) }
    }

    // ------------------------------------------------- prescription files

    /**
     * The order draft id: created when the first prescription file is
     * attached (or at submit), persisted, and reused as the order's
     * idempotency_key. Storage path segment and order doc id therefore
     * always match, and a retried submit reuses the same uploads.
     */
    private fun orderDraftId(): String =
        prefs.getString(KEY_PENDING_ORDER, null)
            ?: UUID.randomUUID().toString().also {
                prefs.edit().putString(KEY_PENDING_ORDER, it).apply()
            }

    /**
     * Validates and starts uploading picked/captured files (camera =
     * single Uri + [localPath]; gallery/PDF = one or more Uris). At most
     * [PrescriptionFileRules.MAX_FILES] attachments are kept; extras and
     * invalid files are reported in [UiState.prescriptionError], never
     * silently dropped.
     */
    fun addPrescriptionFiles(
        uris: List<Uri>,
        localPath: String? = null,
        fallbackContentType: String? = null,
    ) {
        if (uris.isEmpty()) return
        // Prescription upload is account-gated (guest browsing is not):
        // uploads live under the verified customer's uid.
        if (!_state.value.isRegistered) {
            // Return to wherever the upload started (tab or checkout).
            requestAuth(
                if (_state.value.screen == Screen.PRESCRIPTION) {
                    Screen.PRESCRIPTION
                } else {
                    Screen.CHECKOUT
                }
            )
            return
        }
        viewModelScope.launch {
            val problems = mutableListOf<String>()
            for (uri in uris) {
                if (_state.value.prescriptionAttachments.size >= PrescriptionFileRules.MAX_FILES) {
                    problems += "You can attach up to ${PrescriptionFileRules.MAX_FILES} " +
                        "prescription files — the rest were not added."
                    break
                }
                val picked = inspect(uri, fallbackContentType)
                    .onFailure { problems += it.message ?: "That file could not be attached." }
                    .getOrNull() ?: continue
                val attachment = picked.toAttachment(localPath)
                _state.update {
                    it.copy(prescriptionAttachments = it.prescriptionAttachments + attachment)
                }
                startUpload(attachment)
            }
            _state.update {
                it.copy(prescriptionError = problems.distinct().joinToString("\n").ifBlank { null })
            }
        }
    }

    /**
     * Replaces one attachment with a newly picked/captured file. The old
     * upload is cancelled and its storage object deleted (best effort);
     * if the new file is invalid the old attachment is kept untouched.
     */
    fun replacePrescriptionFile(
        attachmentId: String,
        uri: Uri,
        localPath: String? = null,
        fallbackContentType: String? = null,
    ) {
        viewModelScope.launch {
            val picked = inspect(uri, fallbackContentType)
                .onFailure { e ->
                    _state.update {
                        it.copy(prescriptionError = e.message ?: "That file could not be attached.")
                    }
                }
                .getOrNull() ?: return@launch
            val old = _state.value.prescriptionAttachments.find { it.id == attachmentId }
                ?: return@launch
            cancelUploadInternal(old.id)
            deleteUploadedObject(old)
            deleteLocalCapture(old)
            val replacement = picked.toAttachment(localPath)
            _state.update { s ->
                s.copy(
                    prescriptionAttachments = s.prescriptionAttachments.map {
                        if (it.id == attachmentId) replacement else it
                    },
                    prescriptionError = null,
                )
            }
            startUpload(replacement)
        }
    }

    /** Removes an attachment: cancels its upload, deletes its relay upload. */
    fun removePrescriptionFile(attachmentId: String) {
        val attachment = _state.value.prescriptionAttachments.find { it.id == attachmentId }
            ?: return
        cancelUploadInternal(attachmentId)
        _state.update { s ->
            s.copy(prescriptionAttachments =
                s.prescriptionAttachments.filterNot { it.id == attachmentId })
        }
        deleteUploadedObject(attachment)
        deleteLocalCapture(attachment)
    }

    /** Cancels an in-progress upload; the attachment stays for retry/remove. */
    fun cancelPrescriptionUpload(attachmentId: String) {
        updateAttachment(attachmentId) {
            if (it.state == PrescriptionUploadState.UPLOADING) {
                it.copy(state = PrescriptionUploadState.CANCELLED, error = null)
            } else it
        }
        cancelUploadInternal(attachmentId)
    }

    /** Re-uploads a failed/cancelled attachment (same relay upload id). */
    fun retryPrescriptionUpload(attachmentId: String) {
        val attachment = _state.value.prescriptionAttachments.find { it.id == attachmentId }
            ?: return
        if (attachment.state == PrescriptionUploadState.UPLOADING ||
            attachment.state == PrescriptionUploadState.UPLOADED
        ) return
        val retrying = attachment.copy(
            state = PrescriptionUploadState.UPLOADING,
            progressPercent = 0,
            error = null,
            metadata = null,
        )
        updateAttachment(attachmentId) { retrying }
        startUpload(retrying)
    }

    fun clearPrescriptionError() = _state.update { it.copy(prescriptionError = null) }

    /** Begin re-upload for a rejected-prescription order (same order). */
    fun startPrescriptionReupload(orderKey: String) {
        if (_state.value.reuploadOrderKey == orderKey) return
        _state.update {
            it.copy(reuploadOrderKey = orderKey,
                prescriptionAttachments = emptyList(), prescriptionError = null)
        }
    }

    fun submitPrescriptionReupload() {
        val key = _state.value.reuploadOrderKey ?: return
        val files = _state.value.uploadedPrescriptionFiles
        if (files.isEmpty() || _state.value.hasUnfinishedPrescriptionUploads) {
            _state.update { it.copy(prescriptionError =
                "Attach the new prescription and wait for the upload to finish first.") }
            return
        }
        val repository = repo ?: return
        _state.update { it.copy(reuploadSubmitting = true, prescriptionError = null) }
        viewModelScope.launch {
            runCatching { repository.submitPrescriptionReupload(key, files) }
                .onSuccess {
                    _state.update { it.copy(
                        reuploadSubmitting = false, reuploadOrderKey = null,
                        prescriptionAttachments = emptyList(),
                        notice = "New prescription sent — the pharmacy will review it. " +
                            "Your order stays on hold until it is accepted.",
                    ) }
                }
                .onFailure { e ->
                    _state.update { it.copy(reuploadSubmitting = false,
                        prescriptionError = prescriptionUploadErrorText(e)) }
                }
        }
    }

    private suspend fun inspect(
        uri: Uri,
        fallbackContentType: String?,
    ): Result<PickedPrescriptionFile> = withContext(Dispatchers.IO) {
        runCatching { inspectPrescriptionFile(appContext, uri, fallbackContentType = fallbackContentType) }
    }

    private fun PickedPrescriptionFile.toAttachment(localPath: String?) = PrescriptionAttachment(
        id = UUID.randomUUID().toString(),
        uri = uri.toString(),
        fileName = fileName,
        contentType = contentType,
        sizeBytes = sizeBytes,
        localPath = localPath,
    )

    private fun startUpload(attachment: PrescriptionAttachment) {
        val repository = repo
        if (repository == null) {
            updateAttachment(attachment.id) {
                it.copy(
                    state = PrescriptionUploadState.FAILED,
                    error = "Firebase is not configured yet, so the prescription cannot upload.",
                )
            }
            return
        }
        // Identity of THIS attempt's task, filled in once the repository
        // returns it. Callbacks from a superseded attempt (cancel -> retry)
        // must not mutate the new attempt's state.
        val taskRef = arrayOfNulls<PrescriptionUploadHandle>(1)
        fun isCurrentAttempt(): Boolean {
            val registered = uploadTasks[attachment.id]
            return registered == null || registered === taskRef[0]
        }
        val job = viewModelScope.launch {
            try {
                val task = repository.uploadPrescriptionFile(
                    orderDraftId = _state.value.reuploadOrderKey ?: orderDraftId(),
                    attachment = attachment,
                    onProgress = { percent ->
                        if (!isCurrentAttempt()) return@uploadPrescriptionFile
                        updateAttachment(attachment.id) {
                            if (it.state == PrescriptionUploadState.UPLOADING) {
                                it.copy(progressPercent = percent)
                            } else it
                        }
                    },
                    onSuccess = { metadata ->
                        if (!isCurrentAttempt()) return@uploadPrescriptionFile
                        val current = _state.value.prescriptionAttachments
                            .find { it.id == attachment.id }
                        if (current == null ||
                            current.state == PrescriptionUploadState.CANCELLED
                        ) {
                            // Removed/cancelled while finishing: do not keep
                            // an upload the customer no longer wants sent.
                            deleteStorageObject(metadata.storagePath)
                        } else {
                            updateAttachment(attachment.id) {
                                it.copy(
                                    state = PrescriptionUploadState.UPLOADED,
                                    progressPercent = 100,
                                    error = null,
                                    metadata = metadata,
                                )
                            }
                        }
                        uploadTasks.remove(attachment.id)
                    },
                    onFailure = { error ->
                        if (!isCurrentAttempt()) return@uploadPrescriptionFile
                        val current = _state.value.prescriptionAttachments
                            .find { it.id == attachment.id }
                        // A user cancel also lands here; the CANCELLED state
                        // already says what happened, so keep it.
                        if (current != null &&
                            current.state == PrescriptionUploadState.UPLOADING
                        ) {
                            updateAttachment(attachment.id) {
                                it.copy(
                                    state = PrescriptionUploadState.FAILED,
                                    error = prescriptionUploadErrorText(error),
                                )
                            }
                        }
                        uploadTasks.remove(attachment.id)
                    },
                )
                taskRef[0] = task
                uploadTasks[attachment.id] = task
                // Cancel may have been tapped before the task existed.
                val current = _state.value.prescriptionAttachments
                    .find { it.id == attachment.id }
                if (current == null ||
                    current.state == PrescriptionUploadState.CANCELLED
                ) {
                    task.cancel()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                updateAttachment(attachment.id) {
                    if (it.state == PrescriptionUploadState.UPLOADING) {
                        it.copy(
                            state = PrescriptionUploadState.FAILED,
                            error = prescriptionUploadErrorText(e),
                        )
                    } else it
                }
            }
        }
        uploadJobs[attachment.id] = job
    }

    private fun cancelUploadInternal(attachmentId: String) {
        uploadTasks.remove(attachmentId)?.cancel()
        uploadJobs.remove(attachmentId)?.cancel()
    }

    private fun updateAttachment(
        attachmentId: String,
        transform: (PrescriptionAttachment) -> PrescriptionAttachment,
    ) {
        _state.update { s ->
            s.copy(prescriptionAttachments = s.prescriptionAttachments.map {
                if (it.id == attachmentId) transform(it) else it
            })
        }
    }

    /**
     * Specific upload error text: the repository maps every failure
     * (too large, unreadable, upload not switched on, no connection,
     * quota) to a customer-readable [PrescriptionUploadException];
     * show that as-is. Anything unexpected keeps the raw detail.
     */
    private fun prescriptionUploadErrorText(error: Throwable): String =
        if (error is PrescriptionUploadException) {
            error.message ?: "Prescription upload failed. Tap Retry."
        } else {
            "Prescription upload failed. Tap Retry, or send the " +
                "prescription on WhatsApp." +
                (error.message?.let { m -> "\n($m)" } ?: "")
        }

    private fun deleteUploadedObject(attachment: PrescriptionAttachment) {
        attachment.metadata?.storagePath?.let { deleteStorageObject(it) }
    }

    private fun deleteStorageObject(storagePath: String) {
        val repository = repo ?: return
        viewModelScope.launch {
            runCatching { repository.deletePrescriptionFile(storagePath) }
            // Best effort: an orphaned relay upload is unreferenced by any
            // order and unreadable by other customers; the desktop stale
            // sweep deletes it after 7 days.
        }
    }

    private fun deleteLocalCapture(attachment: PrescriptionAttachment) {
        attachment.localPath?.let { path ->
            viewModelScope.launch(Dispatchers.IO) { runCatching { File(path).delete() } }
        }
    }

    /** Feedback relay; onResult(true)=desk queue, false=use WhatsApp. */
    fun submitFeedback(
        isComplaint: Boolean, name: String, phone: String,
        message: String, onResult: (Boolean) -> Unit,
    ) {
        val repository = repo
        if (repository == null || message.isBlank() || phone.isBlank()) {
            onResult(false); return
        }
        viewModelScope.launch {
            val ok = runCatching {
                repository.submitFeedback(
                    if (isComplaint) "complaint" else "feedback",
                    name, phone, message,
                )
            }.isSuccess
            onResult(ok)
        }
    }

    // ------------------------------------------------------------ submit

    fun submitOrder(
        customer: CustomerDetails,
        fulfilment: Fulfilment,
        prescriptionDoctorName: String = "",
        prescriptionPatientName: String = "",
        orderNote: String = "",
        couponCode: String = "",
    ) {
        val repository = repo ?: return
        val s = _state.value
        if (s.cart.isEmpty() || s.submitting) return
        if (!s.isRegistered) {
            // Defence in depth: ordering needs a WhatsApp-verified login.
            requestAuth(Screen.CHECKOUT)
            return
        }
        if (!s.catalogue.profile.orderingEnabled) {
            _state.update {
                it.copy(submitError =
                    "Online ordering is paused by the pharmacy right now. " +
                        "Please call the pharmacy to place your order.")
            }
            return
        }
        val cleanCoupon = Coupon.normalize(couponCode)
        if (cleanCoupon == null) {
            _state.update {
                it.copy(submitError =
                    "That coupon code has characters we cannot send. " +
                        "Please check it and try again.")
            }
            return
        }
        val quote = DeliveryPricing.quote(s.cartTotal, fulfilment, s.catalogue.profile)
        if (!quote.meetsMinimum) {
            _state.update { it.copy(submitError = quote.minimumLabel) }
            return
        }
        // Doctor + patient names are required whenever a prescription
        // is relevant (narcotic paid or free-deal line).
        if (s.requiresPrescription &&
            (prescriptionDoctorName.isBlank() || prescriptionPatientName.isBlank())
        ) {
            _state.update {
                it.copy(submitError =
                    "Please enter the doctor name and patient name on the prescription.")
            }
            return
        }
        // Free-deal narcotics go through the same Rx gate as paid ones.
        if (s.requiresPrescription &&
            (s.uploadedPrescriptionFiles.isEmpty() || s.hasUnfinishedPrescriptionUploads)
        ) {
            _state.update {
                it.copy(submitError =
                    "Please attach the prescription and wait for the upload to finish " +
                        "(retry or remove any failed file) before placing the order.")
            }
            return
        }
        // One key per checkout attempt: a retry after failure reuses the
        // SAME key (and the same prescription uploads under it), so the
        // desktop can never receive the order twice.
        val key = orderDraftId()
        val prescriptionFiles =
            if (s.requiresPrescription) s.uploadedPrescriptionFiles else emptyList()
        _state.update { it.copy(submitting = true, submitError = null) }
        viewModelScope.launch {
            runCatching {
                repository.submitOrder(
                    customer, fulfilment, s.cart,
                    prescriptionDoctorName = if (s.requiresPrescription) {
                        prescriptionDoctorName.trim()
                    } else {
                        ""
                    },
                    prescriptionPatientName = if (s.requiresPrescription) {
                        prescriptionPatientName.trim()
                    } else {
                        ""
                    },
                    prescriptionFiles = prescriptionFiles,
                    idempotencyKey = key,
                    orderNote = orderNote, couponCode = cleanCoupon,
                )
            }.onSuccess { submittedKey ->
                // Local order history for My Orders / reorder / refill.
                val placed = PlacedOrder(
                    key = submittedKey,
                    placedAtMillis = System.currentTimeMillis(),
                    fulfilment = fulfilment.wire,
                    medicinesTotal = s.cartTotal,
                    lines = s.cart.map { line ->
                        PlacedOrderLine(
                            productId = line.product.id,
                            name = line.product.name,
                            kind = line.option.kind,
                            optionLabel = line.option.label,
                            qty = line.qty,
                            unitPrice = line.option.price,
                            requiresPrescription = line.product.requiresPrescription,
                        )
                    },
                    couponCode = cleanCoupon,
                    orderNote = orderNote.trim(),
                    addressLabel = customer.addressLabel.trim(),
                )
                val orders = OrderHistory.add(_state.value.placedOrders, placed)
                prefs.edit()
                    .remove(KEY_PENDING_ORDER)
                    .remove(KEY_CART)
                    .putString(KEY_LAST_ORDER, submittedKey)
                    .putString(KEY_PLACED_ORDERS, OrderHistory.encode(orders))
                    .apply()
                if (s.requiresPrescription) {
                    savePrescriptionNames(prescriptionDoctorName, prescriptionPatientName)
                }
                // Uploaded objects referenced by the order stay for the
                // pharmacy; local camera captures are cleaned up. If the
                // cart ended up non-narcotic, its uploads were not sent
                // with the order, so delete those objects instead.
                s.prescriptionAttachments.forEach { attachment ->
                    deleteLocalCapture(attachment)
                    if (!s.requiresPrescription) deleteUploadedObject(attachment)
                }
                _state.update {
                    it.copy(
                        submitting = false,
                        cart = emptyList(),
                        prescriptionAttachments = emptyList(),
                        prescriptionError = null,
                        lastOrderKey = submittedKey,
                        selectedOrderKey = submittedKey,
                        placedOrders = orders,
                        orderStatus = OrderStatus(submittedKey, status = "placed"),
                        orderStatuses = it.orderStatuses +
                            (submittedKey to OrderStatus(submittedKey, status = "placed")),
                        screen = Screen.STATUS,
                    )
                }
                // Baseline so the first desk stage (Received onwards)
                // notifies; without it the first snapshot would seed
                // silently like a pre-feature order.
                lastStageByOrder[submittedKey] = OrderStages.PLACED_BASELINE
                persistOrderStages()
                listenAllPlacedOrders()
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

    // ------------------------------------------------- pull-to-refresh

    /**
     * Pull-to-refresh on the current screen (Malik, 2026-12-19):
     * reloads live data from the server — catalogue/deals/shop
     * settings, order statuses, account — so the customer never has
     * to close and restart the app to see fresh information. The
     * spinner runs until every fetch in the screen's plan settles;
     * the screen itself is never recreated, so scroll position,
     * search query, cart, checkout form fields and prescription
     * attachments all survive (see PullRefreshLogic). On total
     * failure the old data stays and an honest message shows.
     */
    fun refreshCurrentScreen() {
        refresh(PullRefreshLogic.planFor(_state.value.screen.name))
    }

    fun clearRefreshError() =
        _state.update { it.copy(refreshError = null) }

    private fun refresh(plan: Set<RefreshTarget>) {
        if (plan.isEmpty() || repo == null) return
        if (_state.value.refreshing) return
        _state.update { it.copy(refreshing = true, refreshError = null) }
        viewModelScope.launch {
            val succeeded = mutableSetOf<RefreshTarget>()
            // Sequential on purpose: catalogue first (prices/profile),
            // then orders, then account — each step's result is
            // applied as soon as it lands, and one failure does not
            // cancel the rest.
            if (RefreshTarget.CATALOGUE in plan && refreshCatalogueNow()) {
                succeeded += RefreshTarget.CATALOGUE
            }
            if (RefreshTarget.ORDERS in plan && refreshOrdersNow()) {
                succeeded += RefreshTarget.ORDERS
            }
            if (RefreshTarget.ACCOUNT in plan && refreshAccountNow()) {
                succeeded += RefreshTarget.ACCOUNT
            }
            _state.update {
                it.copy(
                    refreshing = false,
                    refreshError = PullRefreshLogic.failureMessage(
                        plan, succeeded,
                    ),
                )
            }
        }
    }

    /**
     * Live catalogue re-read, bypassing Firestore's cache
     * (Source.SERVER in the repository). A failed or empty read
     * keeps the catalogue already on screen — refresh must never
     * blank a working shop.
     */
    private suspend fun refreshCatalogueNow(): Boolean {
        val repository = repo ?: return false
        val catalogue = runCatching {
            repository.loadCatalogue(fromServer = true)
        }.getOrNull() ?: return false
        if (catalogue.products.isEmpty() &&
            _state.value.catalogue.products.isNotEmpty()
        ) {
            return false
        }
        applyCatalogue(catalogue)
        return true
    }

    /**
     * Re-reads every placed order's status from the server, then
     * re-attaches the live listeners from scratch, so a listener
     * that silently died (network change, long background) cannot
     * strand the screen on a stale stage. With no orders placed
     * there is nothing to fetch and the pull still completes.
     */
    private suspend fun refreshOrdersNow(): Boolean {
        val repository = repo ?: return false
        val keys = PullRefreshLogic.orderKeysToRefresh(
            placedOrderKeys = _state.value.placedOrders.map { it.key },
            selectedOrderKey = _state.value.selectedOrderKey,
            lastOrderKey = _state.value.lastOrderKey,
        )
        var fetched = 0
        for (key in keys) {
            runCatching { repository.fetchOrderStatusOnce(key) }
                .onSuccess { status ->
                    fetched++
                    applyOrderStatus(status)
                }
        }
        restartOrderListeners()
        return keys.isEmpty() || fetched > 0
    }

    /**
     * Force-refreshes the account claims and re-reads the saved
     * profile from the server. Guests have nothing to fetch; for a
     * signed-in customer the profile read is the live check (the
     * claims read alone can fall back to a cached token offline).
     */
    private suspend fun refreshAccountNow(): Boolean {
        val auth = authRepo ?: return false
        val fresh = runCatching {
            auth.currentAccount(refreshClaims = true)
        }.getOrNull()
        if (fresh != null) {
            _state.update {
                it.copy(
                    account = PullRefreshLogic.mergeAccount(
                        it.account, fresh,
                    ),
                )
            }
        }
        if (_state.value.account == null) return true // guest
        return hydrateProfileNow(fromServer = true)
    }

    private fun listenStatus(key: String) {
        val repository = repo ?: return
        if (statusListeners.containsKey(key)) return
        statusListeners[key] = repository.listenOrderStatus(
            idempotencyKey = key,
            onStatus = { status -> applyOrderStatus(status) },
            onError = { /* keep last known status; listener retries itself */ },
        )
        statusListener = statusListeners[key]
    }

    /** Live status docs for every locally placed order (My Orders). */
    private fun listenAllPlacedOrders() {
        val keys = (_state.value.placedOrders.map { it.key } +
            listOfNotNull(_state.value.lastOrderKey)).distinct()
        keys.forEach { listenStatus(it) }
    }

    /**
     * Drops every order-status listener and re-attaches fresh ones.
     * listenStatus() alone no-ops for keys already registered, so
     * without this a dead listener would survive every refresh.
     */
    private fun restartOrderListeners() {
        statusListeners.values.forEach { it.remove() }
        statusListeners.clear()
        statusListener = null
        listenAllPlacedOrders()
    }

    private fun persistOrderStages() {
        prefs.edit().putString(
            KEY_ORDER_STAGES,
            LocalCodec.encode(
                lastStageByOrder.entries.map { listOf(it.key, it.value) }
            ),
        ).apply()
    }

    /**
     * Single entry point for every observed status snapshot (live
     * listener and pull-to-refresh alike): updates state, and on a
     * canonical stage change posts the local notification plus the
     * in-app banner (notice). Dedup/persistence rules live in
     * OrderNotifications.decide — no FCM, so a change is surfaced
     * while the listener is alive or on next app open.
     */
    private fun applyOrderStatus(incoming: OrderStatus) {
        val key = incoming.idempotencyKey
        // customer_received_at is monotonic: a pending server-timestamp
        // snapshot can briefly read back empty and must not un-confirm
        // a receipt the customer already confirmed on this phone.
        val existing = _state.value.orderStatuses[key]
        // A synthetic "placed" (status doc absent) never downgrades a
        // real desk stage already observed.
        if (
            incoming.status == "placed" && existing != null &&
            OrderStages.of(existing) != OrderStage.UNKNOWN
        ) {
            return
        }
        val status = if (
            incoming.customerReceivedAt.isBlank() &&
            existing?.customerReceivedAt?.isNotBlank() == true
        ) {
            incoming.copy(customerReceivedAt = existing.customerReceivedAt)
        } else {
            incoming
        }
        val decision = OrderNotifications.decide(lastStageByOrder[key], status)
        if (lastStageByOrder[key] != decision.persistStageKey) {
            lastStageByOrder[key] = decision.persistStageKey
            persistOrderStages()
        }
        if (decision.shouldNotify) {
            OrderNotifier.notifyStatusChange(appContext, status, decision)
        }
        _state.update { state ->
            state.copy(
                orderStatuses = state.orderStatuses + (key to status),
                orderStatus = if (
                    key == (state.selectedOrderKey ?: state.lastOrderKey)
                ) {
                    status
                } else {
                    state.orderStatus
                },
                notice = if (decision.shouldNotify) {
                    decision.body.ifBlank { decision.title }
                } else {
                    state.notice
                },
            )
        }
    }

    /**
     * Mark as Received (Dispatched/Delivered/Collected): writes
     * customer_received_at to the status doc, then shows the confirmed
     * state immediately; the listener echo carries the server stamp.
     */
    fun markOrderReceived(status: OrderStatus) {
        val repository = repo ?: return
        val key = status.idempotencyKey
        if (!CustomerReceived.canMarkReceived(status)) return
        if (key in _state.value.receivedMarkingKeys) return
        _state.update {
            it.copy(receivedMarkingKeys = it.receivedMarkingKeys + key)
        }
        viewModelScope.launch {
            runCatching { repository.markCustomerReceived(key) }
                .onSuccess {
                    val confirmed = (_state.value.orderStatuses[key] ?: status)
                        .copy(customerReceivedAt = Instant.now().toString())
                    _state.update { state ->
                        state.copy(
                            receivedMarkingKeys =
                                state.receivedMarkingKeys - key,
                            orderStatuses =
                                state.orderStatuses + (key to confirmed),
                            orderStatus = if (
                                key == (state.selectedOrderKey
                                    ?: state.lastOrderKey)
                            ) {
                                confirmed
                            } else {
                                state.orderStatus
                            },
                            notice = "Thank you — receipt confirmed.",
                        )
                    }
                }
                .onFailure {
                    _state.update { state ->
                        state.copy(
                            receivedMarkingKeys =
                                state.receivedMarkingKeys - key,
                            notice = "Could not confirm receipt just now — " +
                                "check your internet and tap Mark as " +
                                "Received again.",
                        )
                    }
                }
        }
    }

    override fun onCleared() {
        otpListener?.remove()
        otpAttemptTimeoutJob?.cancel()
        statusListener?.remove()
        statusListeners.values.forEach { it.remove() }
        statusListeners.clear()
        uploadTasks.values.forEach { it.cancel() }
        uploadTasks.clear()
        super.onCleared()
    }

    companion object {
        private const val KEY_LAST_ORDER = "last_order_key"
        private const val KEY_ONBOARDING_SEEN = "onboarding_seen_v1"
        private const val KEY_PENDING_ORDER = "pending_order_key"
        private const val KEY_RECENT_SEARCHES = "recent_searches_v1"
        private const val KEY_CART = "cart_v1"
        private const val KEY_FULFILMENT = "fulfilment_v1"
        private const val KEY_ADDRESSES = "saved_addresses_v1"
        private const val KEY_PLACED_ORDERS = "placed_orders_v1"
        private const val KEY_RX_REFS = "prescription_refs_v1"
        private const val KEY_RX_DOCTOR = "prescription_doctor_name_v1"
        private const val KEY_RX_PATIENT = "prescription_patient_name_v1"
        private const val KEY_REVIEW_PROMPTED = "review_prompted_v1"
        private const val KEY_ORDER_STAGES = "order_stages_v1"
    }
}
