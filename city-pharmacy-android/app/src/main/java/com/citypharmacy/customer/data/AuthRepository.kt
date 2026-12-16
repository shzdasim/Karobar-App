package com.citypharmacy.customer.data

import android.app.Activity
import com.citypharmacy.customer.model.AuthValidation
import com.citypharmacy.customer.model.CustomerAccount
import com.google.firebase.FirebaseException
import com.google.firebase.auth.EmailAuthProvider
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthInvalidCredentialsException
import com.google.firebase.auth.FirebaseAuthUserCollisionException
import com.google.firebase.auth.PhoneAuthCredential
import com.google.firebase.auth.PhoneAuthOptions
import com.google.firebase.auth.PhoneAuthProvider
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.SetOptions
import kotlinx.coroutines.tasks.await
import java.time.Instant
import java.util.concurrent.TimeUnit

/**
 * Customer accounts: mobile number + password, email optional, OTP
 * proves the mobile.
 *
 * Identity model (see AuthValidation): login credential is
 * email/password with a synthetic internal email derived from the
 * number; Firebase Phone Auth OTP credential is LINKED to the same
 * uid. Registration links both credentials onto the existing
 * anonymous user when one exists, so orders/prescriptions placed
 * before registering stay attached to the account (same uid).
 *
 * OTP channel: Firebase Phone Auth SMS. First 10 SMS/day are not
 * billed (effectively free at launch volume); Pakistan rate after
 * that is US$0.20/SMS and the project must be on Blaze with the SMS
 * region policy restricted to PK. At sustained volume move OTP
 * delivery to a local PK short-code gateway (~Rs 4.8/SMS) — see
 * README "OTP costs". OTPs are NEVER sent from the shop WhatsApp
 * number (unofficial automation risks a ban on the shop inbox).
 */
class AuthRepository(
    private val auth: FirebaseAuth = FirebaseAuth.getInstance(),
    private val db: FirebaseFirestore = FirebaseFirestore.getInstance(),
) {

    /** Current registered account, or null (signed out / anonymous only). */
    fun currentAccount(): CustomerAccount? {
        val user = auth.currentUser ?: return null
        if (user.isAnonymous) return null
        return CustomerAccount(
            uid = user.uid,
            name = user.displayName ?: "",
            phoneE164 = user.phoneNumber ?: "",
            email = user.email?.takeUnless { it.endsWith("@phone.citypharmacy.app") } ?: "",
            phoneVerified = !user.phoneNumber.isNullOrBlank(),
        )
    }

    /** Anonymous bootstrap so registration can link onto the same uid. */
    suspend fun ensureAnonymous() {
        if (auth.currentUser == null) auth.signInAnonymously().await()
    }

    /**
     * Register step 1: create/link the mobile+password credential.
     * Returns the uid. Throws AuthProblem with a customer-readable
     * message. OTP verification (step 2) must follow before ordering.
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

    /** Login with mobile + password. */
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
        return currentAccount() ?: throw AuthProblem("Login failed. Please try again.")
    }

    /**
     * Sends the OTP SMS. [onCodeSent] receives (verificationId,
     * resendToken); [onAutoVerified] fires when Android auto-retrieves
     * the SMS (credential ready to link/sign in); [onError] is
     * customer-readable.
     */
    fun sendOtp(
        activity: Activity,
        phoneE164: String,
        resendToken: PhoneAuthProvider.ForceResendingToken? = null,
        onCodeSent: (String, PhoneAuthProvider.ForceResendingToken) -> Unit,
        onAutoVerified: (PhoneAuthCredential) -> Unit,
        onError: (String) -> Unit,
    ) {
        val callbacks = object : PhoneAuthProvider.OnVerificationStateChangedCallbacks() {
            override fun onVerificationCompleted(credential: PhoneAuthCredential) =
                onAutoVerified(credential)

            override fun onVerificationFailed(e: FirebaseException) =
                onError(friendly(e, "Could not send the OTP. Please try again."))

            override fun onCodeSent(
                verificationId: String,
                token: PhoneAuthProvider.ForceResendingToken,
            ) = onCodeSent(verificationId, token)
        }
        val builder = PhoneAuthOptions.newBuilder(auth)
            .setPhoneNumber(phoneE164)
            .setTimeout(60L, TimeUnit.SECONDS)
            .setActivity(activity)
            .setCallbacks(callbacks)
        if (resendToken != null) builder.setForceResendingToken(resendToken)
        PhoneAuthProvider.verifyPhoneNumber(builder.build())
    }

    fun credentialFor(verificationId: String, code: String): PhoneAuthCredential =
        PhoneAuthProvider.getCredential(verificationId, code)

    /**
     * Links a verified phone credential to the signed-in account
     * (registration / finish-verification). Same uid is preserved.
     */
    suspend fun linkPhone(credential: PhoneAuthCredential): CustomerAccount {
        val user = auth.currentUser
            ?: throw AuthProblem("Please log in first, then verify your mobile.")
        try {
            user.linkWithCredential(credential).await()
        } catch (e: FirebaseAuthUserCollisionException) {
            throw AuthProblem(
                "This mobile number is already verified on another account. " +
                    "Please log in with that number."
            )
        } catch (e: FirebaseAuthInvalidCredentialsException) {
            throw AuthProblem("Wrong or expired OTP. Please check the code and try again.")
        } catch (e: Exception) {
            throw AuthProblem(friendly(e, "OTP verification failed. Please try again."))
        }
        return currentAccount() ?: throw AuthProblem("Verification failed. Please try again.")
    }

    /**
     * Forgot-password: sign in with the OTP-verified phone credential
     * (same uid, because the phone was linked at registration), then
     * [setNewPassword]. Only works for numbers that completed OTP
     * verification at registration.
     */
    suspend fun signInWithPhoneCredential(credential: PhoneAuthCredential): CustomerAccount {
        try {
            auth.signInWithCredential(credential).await()
        } catch (e: FirebaseAuthInvalidCredentialsException) {
            throw AuthProblem("Wrong or expired OTP. Please check the code and try again.")
        } catch (e: Exception) {
            throw AuthProblem(friendly(e, "OTP verification failed. Please try again."))
        }
        return currentAccount() ?: throw AuthProblem("Verification failed. Please try again.")
    }

    /** Sets a new password after OTP sign-in (recent-login satisfied). */
    suspend fun setNewPassword(phoneE164: String, newPassword: String) {
        val user = auth.currentUser ?: throw AuthProblem("Please verify the OTP first.")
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

    /** Loads the profile doc to prefill name/email; null when absent. */
    suspend fun loadProfile(): Map<String, Any?>? {
        val uid = auth.currentUser?.uid ?: return null
        return runCatching {
            db.collection(COL_PROFILES).document(uid).get().await().data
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
    }
}

/** Customer-readable auth failure. */
class AuthProblem(message: String) : Exception(message)
