package com.citypharmacy.customer.data

import com.citypharmacy.customer.model.AuthValidation
import com.citypharmacy.customer.model.CustomerAccount
import com.citypharmacy.customer.model.OtpPurpose
import com.citypharmacy.customer.model.OtpRequestUpdate
import com.citypharmacy.customer.model.OtpStatus
import com.citypharmacy.customer.model.WhatsAppOtp
import com.google.firebase.auth.EmailAuthProvider
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthInvalidCredentialsException
import com.google.firebase.auth.FirebaseAuthUserCollisionException
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.SetOptions
import com.google.firebase.firestore.Source
import kotlinx.coroutines.tasks.await
import java.time.Instant

/**
 * Customer accounts: mobile number + password, email optional, a
 * WhatsApp OTP proves the mobile.
 *
 * Identity model (see AuthValidation): login credential is
 * email/password with a synthetic internal email derived from the
 * number. Registration links that credential onto the existing
 * anonymous user when one exists, so orders/prescriptions placed
 * before registering stay attached to the account (same uid).
 *
 * OTP channel: WhatsApp from the shop PC — Firebase Phone Auth / SMS
 * is NOT used anywhere. The app creates a `customer_otp_requests`
 * doc (see WhatsAppOtp for the exact contract), the shop sends the
 * 6-digit code on WhatsApp and answers on the same doc. Register
 * verification lands as custom claims (`wa_phone_verified` /
 * `wa_phone`; legacy SMS `phone_number` claim still honoured), so
 * [currentAccount] reads the ID token, force-refreshing it after
 * verify and on login. Password reset verification returns a
 * `reset_token` custom token in the doc; signing in with it lands
 * on the real account uid, where [setNewPassword] runs.
 */
class AuthRepository(
    private val auth: FirebaseAuth = FirebaseAuth.getInstance(),
    private val db: FirebaseFirestore = FirebaseFirestore.getInstance(),
) {

    /**
     * Current registered account, or null (signed out / anonymous
     * only). phoneVerified/phone come from the ID-token claims
     * (wa_phone_verified/wa_phone, legacy phone_number fallback).
     * [refreshClaims] force-refreshes the token first — required
     * after OTP verify and on login, when the shop may have just set
     * the claims; a failed refresh (offline) falls back to the
     * cached token instead of signing the customer out.
     */
    suspend fun currentAccount(refreshClaims: Boolean = false): CustomerAccount? {
        val user = auth.currentUser ?: return null
        if (user.isAnonymous) return null
        val claims: Map<String, Any?> = runCatching {
            user.getIdToken(refreshClaims).await().claims
        }.getOrElse {
            if (!refreshClaims) emptyMap()
            else runCatching { user.getIdToken(false).await().claims }
                .getOrDefault(emptyMap())
        }
        val verifiedPhone = WhatsAppOtp.verifiedPhoneFromClaims(claims)
        return CustomerAccount(
            uid = user.uid,
            name = user.displayName ?: "",
            // Verified claim phone first; before verification the
            // number is still known from the synthetic login email,
            // so the OTP step can resume for the right number.
            phoneE164 = verifiedPhone ?: user.phoneNumber
                ?: phoneFromSyntheticEmail(user.email) ?: "",
            email = user.email?.takeUnless { it.endsWith("@phone.citypharmacy.app") } ?: "",
            phoneVerified = WhatsAppOtp.isPhoneVerified(claims) ||
                !user.phoneNumber.isNullOrBlank(),
        )
    }

    private fun phoneFromSyntheticEmail(email: String?): String? {
        val local = email?.substringBefore("@") ?: return null
        if (!email.endsWith("@phone.citypharmacy.app")) return null
        if (local.length != 12 || !local.startsWith("92") || !local.all { it.isDigit() }) {
            return null
        }
        return "+$local"
    }

    /** Anonymous bootstrap so registration/reset can run signed-in. */
    suspend fun ensureAnonymous() {
        if (auth.currentUser == null) auth.signInAnonymously().await()
    }

    /**
     * Register step 1: create/link the mobile+password credential.
     * Returns the uid. Throws AuthProblem with a customer-readable
     * message. WhatsApp OTP verification (step 2) must follow before
     * ordering.
     */
    suspend fun registerWithPassword(phoneE164: String, password: String): String {
        val credential = EmailAuthProvider.getCredential(
            AuthValidation.syntheticEmail(phoneE164), password
        )
        return try {
            val current = auth.currentUser
            val result = if (current != null && current.isAnonymous) {
                current.linkWithCredential(credential).await()
            } else {
                auth.createUserWithEmailAndPassword(
                    AuthValidation.syntheticEmail(phoneE164), password
                ).await()
            }
            result.user?.uid ?: error("Registration returned no user")
        } catch (e: FirebaseAuthUserCollisionException) {
            throw AuthProblem(
                "This mobile number is already registered. Please log in instead."
            )
        } catch (e: Exception) {
            throw AuthProblem(friendly(e, "Registration failed. Please try again."))
        }
    }

    /** Login with mobile + password; claims are force-refreshed. */
    suspend fun loginWithPassword(phoneE164: String, password: String): CustomerAccount {
        try {
            auth.signInWithEmailAndPassword(
                AuthValidation.syntheticEmail(phoneE164), password
            ).await()
        } catch (e: FirebaseAuthInvalidCredentialsException) {
            throw AuthProblem("Wrong mobile number or password.")
        } catch (e: Exception) {
            throw AuthProblem(friendly(e, "Login failed. Please try again."))
        }
        return currentAccount(refreshClaims = true)
            ?: throw AuthProblem("Login failed. Please try again.")
    }

    // ------------------------------------------------------ WhatsApp OTP

    /**
     * Creates the OTP request doc the shop PC watches:
     * {uid, phone_e164, purpose, status: "pending",
     *  created_at: serverTimestamp}. Returns the request id.
     * For [OtpPurpose.RESET] the caller must have bootstrapped an
     * anonymous session first (rules require a signed-in uid).
     */
    suspend fun requestOtp(phoneE164: String, purpose: OtpPurpose): String {
        val uid = auth.currentUser?.uid
            ?: throw AuthProblem("Please try again in a moment.")
        val doc = db.collection(COL_OTP_REQUESTS).document()
        try {
            doc.set(
                mapOf(
                    "uid" to uid,
                    "phone_e164" to phoneE164,
                    "purpose" to purpose.wire,
                    "status" to OtpStatus.PENDING.wire,
                    "created_at" to FieldValue.serverTimestamp(),
                )
            ).await()
        } catch (e: Exception) {
            throw AuthProblem(
                friendly(e, "Could not request the WhatsApp code. Please try again.")
            )
        }
        return doc.id
    }

    /** Listens to the customer's own OTP request doc. */
    fun listenOtpRequest(
        requestId: String,
        onUpdate: (OtpRequestUpdate) -> Unit,
        onError: (String) -> Unit,
    ): ListenerRegistration =
        db.collection(COL_OTP_REQUESTS).document(requestId)
            .addSnapshotListener { snapshot, error ->
                if (error != null) {
                    onError(
                        friendly(error, "Lost connection while waiting for the code.")
                    )
                    return@addSnapshotListener
                }
                val data = snapshot?.data ?: return@addSnapshotListener
                onUpdate(
                    OtpRequestUpdate(
                        requestId = requestId,
                        status = OtpStatus.fromWire(data["status"] as? String),
                        customerMessage =
                            (data["customer_message"] as? String)
                                ?.takeIf { it.isNotBlank() },
                        attemptsLeft = (data["attempts_left"] as? Number)?.toInt(),
                        resetToken = (data["reset_token"] as? String)
                            ?.takeIf { it.isNotBlank() },
                    )
                )
            }

    /**
     * Submits a typed code as attempt_hash =
     * sha256hex(requestId + ":" + code) with attempt_at (server
     * timestamp). Those are the only fields written (rules allow
     * exactly them while status is sent/wrong); the shop answers on
     * the same doc (verified / wrong + customer_message +
     * attempts_left / expired / locked).
     */
    suspend fun submitOtpAttempt(requestId: String, code: String) {
        try {
            db.collection(COL_OTP_REQUESTS).document(requestId).update(
                mapOf(
                    "attempt_hash" to WhatsAppOtp.attemptHash(requestId, code),
                    "attempt_at" to FieldValue.serverTimestamp(),
                )
            ).await()
        } catch (e: Exception) {
            throw AuthProblem(
                friendly(e, "Could not check the code. Please try again.")
            )
        }
    }

    /**
     * Forgot-password: sign in with the reset_token custom token the
     * shop put in the verified reset request doc. Lands on the real
     * account uid; [setNewPassword] follows immediately.
     */
    suspend fun signInWithResetToken(resetToken: String): CustomerAccount {
        try {
            auth.signInWithCustomToken(resetToken).await()
        } catch (e: Exception) {
            throw AuthProblem(
                friendly(
                    e,
                    "This reset code has expired. Please request a new code on WhatsApp."
                )
            )
        }
        return currentAccount(refreshClaims = true)
            ?: throw AuthProblem("Verification failed. Please try again.")
    }

    /**
     * Best-effort cleanup after a successful reset: clear reset_token
     * (set it null — the only post-verified client write the rules
     * allow). After signInWithCustomToken the uid no longer matches
     * the anonymous uid that created the doc, so the rules may refuse
     * this — that is fine, the shop expires and cleans up verified
     * reset requests itself. Never throws.
     */
    suspend fun consumeResetRequest(requestId: String) {
        runCatching {
            db.collection(COL_OTP_REQUESTS).document(requestId)
                .update(mapOf<String, Any?>("reset_token" to null))
                .await()
        }
    }

    /** Sets a new password after reset-token sign-in (recent login). */
    suspend fun setNewPassword(phoneE164: String, newPassword: String) {
        val user = auth.currentUser ?: throw AuthProblem("Please verify the code first.")
        try {
            val hasPassword = user.providerData.any { it.providerId == "password" }
            if (hasPassword) {
                user.updatePassword(newPassword).await()
            } else {
                user.linkWithCredential(
                    EmailAuthProvider.getCredential(
                        AuthValidation.syntheticEmail(phoneE164), newPassword
                    )
                ).await()
            }
        } catch (e: Exception) {
            throw AuthProblem(friendly(e, "Could not set the new password. Please try again."))
        }
    }

    /** Saves/updates customer_profiles/{uid} (own-doc rules). */
    suspend fun saveProfile(name: String, phoneE164: String, email: String) {
        val uid = auth.currentUser?.uid ?: return
        val now = Instant.now().toString()
        db.collection(COL_PROFILES).document(uid).set(
            mapOf(
                "uid" to uid,
                "name" to name.trim(),
                "phone_e164" to phoneE164,
                "email" to email.trim(),
                "updated_at" to now,
            ),
            SetOptions.merge(),
        ).await()
    }

    /**
     * Loads the profile doc to prefill name/email; null when absent.
     * Pull-to-refresh passes [fromServer] so the read cannot be
     * answered from Firestore's on-device cache.
     */
    suspend fun loadProfile(fromServer: Boolean = false): Map<String, Any?>? {
        val uid = auth.currentUser?.uid ?: return null
        return runCatching {
            db.collection(COL_PROFILES).document(uid)
                .get(if (fromServer) Source.SERVER else Source.DEFAULT)
                .await().data
        }.getOrNull()
    }

    suspend fun signOut() {
        auth.signOut()
        ensureAnonymous()
    }

    private fun friendly(e: Exception, fallback: String): String {
        val msg = e.message ?: return fallback
        return when {
            "network" in msg.lowercase() ->
                "No internet connection. Check your connection and try again."
            "too-many-requests" in msg || "quota" in msg.lowercase() ->
                "Too many attempts. Please wait a while and try again."
            "operation-not-allowed" in msg ->
                "This sign-in method is not enabled yet. Please contact City Pharmacy."
            else -> fallback
        }
    }

    companion object {
        const val COL_PROFILES = "customer_profiles"
        const val COL_OTP_REQUESTS = "customer_otp_requests"
    }
}

/** Customer-readable auth failure. */
class AuthProblem(message: String) : Exception(message)
