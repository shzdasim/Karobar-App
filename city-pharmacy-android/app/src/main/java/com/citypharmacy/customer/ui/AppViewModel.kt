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
import com.citypharmacy.customer.data.inspectPrescriptionFile
import com.citypharmacy.customer.model.AuthValidation
import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.CustomerAccount
import com.citypharmacy.customer.model.Catalogue
import com.citypharmacy.customer.model.CustomerDetails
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
import com.citypharmacy.customer.model.QuantitySelection
import com.citypharmacy.customer.model.ShellLogic
import com.citypharmacy.customer.model.WhatsAppOtp
import com.citypharmacy.customer.model.SellOption
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.storage.UploadTask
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
import java.util.UUID

enum class Screen {
    HOME, DEALS, PRODUCTS, CART, CHECKOUT, PRESCRIPTION,
    STATUS, ACCOUNT, INFO, FAVOURITES, AUTH,
}

enum class AuthStep { REGISTER, LOGIN, OTP, RESET_OTP, DONE }

data class UiState(
    val loading: Boolean = true,
    val error: String? = null,
    val catalogue: Catalogue = Catalogue(),
    val query: String = "",
    val category: String = "All",
    val cart: List<CartLine> = emptyList(),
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
    val orderRefreshing: Boolean = false,
    val orderRefreshError: String? = null,
    val prescriptionAttachments: List<PrescriptionAttachment> = emptyList(),
    val prescriptionError: String? = null,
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
    val cartTotal: Double get() = cart.sumOf { it.lineTotal }
    val cartHasNarcotic: Boolean get() = cart.any { it.product.requiresPrescription }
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
    private val uploadTasks = mutableMapOf<String, UploadTask>()
    private val uploadJobs = mutableMapOf<String, Job>()

    private val _state = MutableStateFlow(
        UiState(
            lastOrderKey = prefs.getString(KEY_LAST_ORDER, null),
            onboardingSeen = prefs.getBoolean(KEY_ONBOARDING_SEEN, false),
        )
    )
    val state: StateFlow<UiState> = _state.asStateFlow()

    /** Called once Firebase is confirmed configured (see MainActivity). */
    fun start() {
        if (repo != null) return
        repo = CityPharmacyRepository()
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
                _state.value.lastOrderKey?.let { listenStatus(it) }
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
            prefs.edit().remove(KEY_LAST_ORDER).remove(KEY_PENDING_ORDER).apply()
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
        _state.value.lastOrderKey?.let { listenStatus(it) }
    }

    private fun hydrateProfile() {
        val auth = authRepo ?: return
        viewModelScope.launch {
            val profile = auth.loadProfile() ?: return@launch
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
        }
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
        _state.update { it.copy(category = category, screen = Screen.PRODUCTS, submitError = null) }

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
        _state.update { s ->
            s.copy(cart = QuantitySelection.apply(s.cart, product, option, qty, editingKind))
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
            requestAuth(Screen.CHECKOUT)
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

    /** Removes an attachment: cancels its upload, deletes its storage object. */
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

    /** Re-uploads a failed/cancelled attachment to the same storage path. */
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
        val taskRef = arrayOfNulls<UploadTask>(1)
        fun isCurrentAttempt(): Boolean {
            val registered = uploadTasks[attachment.id]
            return registered == null || registered === taskRef[0]
        }
        val job = viewModelScope.launch {
            try {
                val task = repository.uploadPrescriptionFile(
                    orderDraftId = orderDraftId(),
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
                            // an object the customer no longer wants sent.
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
                                    error = "Upload failed. Check your internet and tap Retry." +
                                        (error.message?.let { m -> "\n($m)" } ?: ""),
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
                            error = "Upload failed. Check your internet and tap Retry." +
                                (e.message?.let { m -> "\n($m)" } ?: ""),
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

    private fun deleteUploadedObject(attachment: PrescriptionAttachment) {
        attachment.metadata?.storagePath?.let { deleteStorageObject(it) }
    }

    private fun deleteStorageObject(storagePath: String) {
        val repository = repo ?: return
        viewModelScope.launch {
            runCatching { repository.deletePrescriptionFile(storagePath) }
            // Best effort: an orphaned object is unreferenced by any order
            // and unreadable by the app; server lifecycle cleanup covers it.
        }
    }

    private fun deleteLocalCapture(attachment: PrescriptionAttachment) {
        attachment.localPath?.let { path ->
            viewModelScope.launch(Dispatchers.IO) { runCatching { File(path).delete() } }
        }
    }

    // ------------------------------------------------------------ submit

    fun submitOrder(
        customer: CustomerDetails,
        fulfilment: Fulfilment,
        prescriptionRefs: List<String>,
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
        if (s.cartHasNarcotic &&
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
            if (s.cartHasNarcotic) s.uploadedPrescriptionFiles else emptyList()
        _state.update { it.copy(submitting = true, submitError = null) }
        viewModelScope.launch {
            runCatching {
                repository.submitOrder(
                    customer, fulfilment, s.cart, prescriptionRefs, prescriptionFiles, key
                )
            }.onSuccess { submittedKey ->
                prefs.edit()
                    .remove(KEY_PENDING_ORDER)
                    .putString(KEY_LAST_ORDER, submittedKey)
                    .apply()
                // Uploaded objects referenced by the order stay for the
                // pharmacy; local camera captures are cleaned up. If the
                // cart ended up non-narcotic, its uploads were not sent
                // with the order, so delete those objects instead.
                s.prescriptionAttachments.forEach { attachment ->
                    deleteLocalCapture(attachment)
                    if (!s.cartHasNarcotic) deleteUploadedObject(attachment)
                }
                _state.update {
                    it.copy(
                        submitting = false,
                        cart = emptyList(),
                        prescriptionAttachments = emptyList(),
                        prescriptionError = null,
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

    /**
     * Pull-to-refresh on order tracking: fetch the latest stage from
     * the server now and re-attach the live listener, so the screen
     * never needs an app restart to show Packed/Dispatched/Delivered.
     */
    fun refreshOrderStatus() {
        val key = _state.value.lastOrderKey ?: return
        val repository = repo ?: return
        if (_state.value.orderRefreshing) return
        _state.update { it.copy(orderRefreshing = true, orderRefreshError = null) }
        viewModelScope.launch {
            try {
                val status = repository.fetchOrderStatusOnce(key)
                _state.update {
                    it.copy(orderStatus = status, orderRefreshing = false)
                }
                listenStatus(key)
            } catch (e: Exception) {
                _state.update {
                    it.copy(
                        orderRefreshing = false,
                        orderRefreshError =
                            "Could not refresh just now — check your internet and pull down again.",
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
        otpListener?.remove()
        otpAttemptTimeoutJob?.cancel()
        statusListener?.remove()
        uploadTasks.values.forEach { it.cancel() }
        uploadTasks.clear()
        super.onCleared()
    }

    companion object {
        private const val KEY_LAST_ORDER = "last_order_key"
        private const val KEY_ONBOARDING_SEEN = "onboarding_seen_v1"
        private const val KEY_PENDING_ORDER = "pending_order_key"
    }
}
