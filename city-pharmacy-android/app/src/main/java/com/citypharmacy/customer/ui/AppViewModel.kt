package com.citypharmacy.customer.ui

import android.app.Application
import android.content.Context
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import android.app.Activity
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
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.SellOption
import com.google.firebase.auth.PhoneAuthCredential
import com.google.firebase.auth.PhoneAuthProvider
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.storage.UploadTask
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.UUID

enum class Screen { PRODUCTS, CART, CHECKOUT, STATUS, ACCOUNT }

enum class AuthStep { REGISTER, LOGIN, OTP, RESET_OTP, DONE }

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
    val prescriptionAttachments: List<PrescriptionAttachment> = emptyList(),
    val prescriptionError: String? = null,
    // ---- account (register first, then login; OTP-verified mobile) ----
    val authReady: Boolean = false,
    val account: CustomerAccount? = null,
    val authStep: AuthStep = AuthStep.REGISTER,
    val authBusy: Boolean = false,
    val authError: String? = null,
    val authNotice: String? = null,
    val pendingPhone: String = "",
    val otpSentAt: Long = 0L,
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

    private val appContext: Context = app.applicationContext
    private val prefs = app.getSharedPreferences("city_pharmacy", Context.MODE_PRIVATE)
    private var repo: CityPharmacyRepository? = null
    private var authRepo: AuthRepository? = null
    private var otpVerificationId: String? = null
    private var otpResendToken: PhoneAuthProvider.ForceResendingToken? = null
    private var pendingName: String = ""
    private var pendingEmail: String = ""
    private var statusListener: ListenerRegistration? = null
    private val uploadTasks = mutableMapOf<String, UploadTask>()
    private val uploadJobs = mutableMapOf<String, Job>()

    private val _state = MutableStateFlow(
        UiState(lastOrderKey = prefs.getString(KEY_LAST_ORDER, null))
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
            val account = authRepo?.currentAccount()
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
            if (account != null && account.phoneVerified) {
                hydrateProfile()
                loadCatalogue()
                _state.value.lastOrderKey?.let { listenStatus(it) }
            }
        }
    }

    // ------------------------------------------------------------ account

    fun showRegister() = _state.update {
        it.copy(authStep = AuthStep.REGISTER, authError = null, authNotice = null)
    }

    fun showLogin() = _state.update {
        it.copy(authStep = AuthStep.LOGIN, authError = null, authNotice = null, pendingPhone = "")
    }

    fun showReset() = _state.update {
        it.copy(authStep = AuthStep.RESET_OTP, authError = null, authNotice = null, pendingPhone = "")
    }

    fun cancelOtp() {
        otpVerificationId = null
        otpResendToken = null
        _state.update {
            it.copy(authStep = AuthStep.REGISTER, authError = null, pendingPhone = "")
        }
    }

    fun register(
        activity: Activity,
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
                    sendOtpInternal(activity, phone)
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
                        // Registered but OTP never finished: verify now.
                        _state.update { s ->
                            s.copy(
                                authBusy = false,
                                account = account,
                                pendingPhone = phone,
                                authStep = AuthStep.OTP,
                                authNotice = "Please verify your mobile number to continue.",
                            )
                        }
                    }
                }
                .onFailure { e -> authFailed(e) }
        }
    }

    fun resendOtp(activity: Activity) {
        val phone = _state.value.pendingPhone
        if (phone.isBlank()) return
        sendOtpInternal(activity, phone, resend = true)
    }

    fun verifyOtp(code: String) {
        val auth = authRepo ?: return
        val verificationId = otpVerificationId
        if (!AuthValidation.isValidOtp(code) || verificationId == null) {
            _state.update {
                it.copy(authError = "Please enter the 6-digit OTP code sent to your mobile.")
            }
            return
        }
        _state.update { it.copy(authBusy = true, authError = null) }
        viewModelScope.launch {
            runCatching { auth.linkPhone(auth.credentialFor(verificationId, code)) }
                .onSuccess { account -> finishVerification(account) }
                .onFailure { e -> authFailed(e) }
        }
    }

    fun sendResetOtp(activity: Activity, phoneRaw: String) {
        val phone = AuthValidation.normalizePkMobile(phoneRaw)
        if (phone == null) {
            _state.update {
                it.copy(authError = "Please enter a valid Pakistani mobile number, e.g. 0300 1234567.")
            }
            return
        }
        _state.update {
            it.copy(authBusy = false, authError = null, authNotice = null, pendingPhone = phone)
        }
        sendOtpInternal(activity, phone)
    }

    fun resetPassword(code: String, newPassword: String, confirm: String) {
        val auth = authRepo ?: return
        val verificationId = otpVerificationId
        val phone = _state.value.pendingPhone
        val problem = when {
            !AuthValidation.isValidOtp(code) || verificationId == null ->
                "Please enter the 6-digit OTP code sent to your mobile."
            newPassword != confirm -> "Passwords do not match."
            else -> AuthValidation.passwordProblem(newPassword)
        }
        if (problem != null || verificationId == null) {
            _state.update { it.copy(authError = problem) }
            return
        }
        _state.update { it.copy(authBusy = true, authError = null) }
        viewModelScope.launch {
            runCatching {
                auth.signInWithPhoneCredential(auth.credentialFor(verificationId, code))
                auth.setNewPassword(phone, newPassword)
                auth.currentAccount()
            }.onSuccess { account ->
                if (account != null) {
                    _state.update {
                        it.copy(authNotice = "Password changed. You are logged in.")
                    }
                    finishVerification(account)
                } else {
                    _state.update {
                        it.copy(authBusy = false, authStep = AuthStep.LOGIN,
                            authNotice = "Password changed. Please log in.")
                    }
                }
            }.onFailure { e -> authFailed(e) }
        }
    }

    fun logout() {
        val auth = authRepo ?: return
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
                    cart = emptyList(),
                    prescriptionAttachments = emptyList(),
                    lastOrderKey = null,
                    orderStatus = null,
                    screen = Screen.PRODUCTS,
                )
            }
        }
    }

    private fun sendOtpInternal(activity: Activity, phone: String, resend: Boolean = false) {
        val auth = authRepo ?: return
        _state.update { it.copy(authBusy = true, authError = null) }
        auth.sendOtp(
            activity = activity,
            phoneE164 = phone,
            resendToken = if (resend) otpResendToken else null,
            onCodeSent = { verificationId, token ->
                otpVerificationId = verificationId
                otpResendToken = token
                _state.update {
                    it.copy(
                        authBusy = false,
                        otpSentAt = System.currentTimeMillis(),
                        authNotice = "OTP sent to $phone",
                    )
                }
            },
            onAutoVerified = { credential: PhoneAuthCredential ->
                // SMS auto-retrieved: link/sign in without typing.
                viewModelScope.launch {
                    val step = _state.value.authStep
                    runCatching {
                        if (step == AuthStep.RESET_OTP) {
                            auth.signInWithPhoneCredential(credential)
                        } else {
                            auth.linkPhone(credential)
                        }
                    }.onSuccess { account ->
                        if (step == AuthStep.RESET_OTP) {
                            _state.update {
                                it.copy(authBusy = false,
                                    authNotice = "Mobile verified. Set your new password.")
                            }
                        } else {
                            finishVerification(account)
                        }
                    }.onFailure { e -> authFailed(e) }
                }
            },
            onError = { message ->
                _state.update { it.copy(authBusy = false, authError = message) }
            },
        )
    }

    private suspend fun finishVerification(account: CustomerAccount) {
        val auth = authRepo
        if (auth != null && pendingName.isNotBlank()) {
            runCatching {
                auth.saveProfile(pendingName, account.phoneE164, pendingEmail)
            }
        }
        onSignedIn(account.copy(name = pendingName.ifBlank { account.name },
            email = pendingEmail.ifBlank { account.email }))
    }

    private fun onSignedIn(account: CustomerAccount) {
        _state.update {
            it.copy(
                authBusy = false,
                authError = null,
                account = account,
                authStep = AuthStep.DONE,
                screen = Screen.PRODUCTS,
            )
        }
        hydrateProfile()
        loadCatalogue()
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
        uploadTasks.values.forEach { it.cancel() }
        uploadTasks.clear()
        super.onCleared()
    }

    companion object {
        private const val KEY_LAST_ORDER = "last_order_key"
        private const val KEY_PENDING_ORDER = "pending_order_key"
    }
}
