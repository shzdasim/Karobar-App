package com.citypharmacy.customer.model

import java.security.MessageDigest

/**
 * WhatsApp OTP contract with desktop Karobar (shop PC sends the code
 * from the shop WhatsApp; Firebase Phone Auth / SMS is NOT used).
 *
 * The app creates `customer_otp_requests/{requestId}`:
 *   { uid, phone_e164, purpose: "register"|"reset",
 *     status: "pending", created_at: <serverTimestamp> }
 * then listens to its own doc. The shop PC (Admin SDK) moves it to
 * "sent" once the WhatsApp message goes out, or "failed" (with a
 * customer-readable `customer_message`, e.g. shop offline). The app
 * submits a code by updating only `attempt_hash` =
 * sha256hex(requestId + ":" + code) plus `attempt_at` (server
 * timestamp, so re-entering the same code counts as a new attempt)
 * — the plain code never leaves the phone. The shop answers on the
 * same doc: "verified", "expired" or "locked", or "wrong" with
 * `customer_message` + `attempts_left` after a wrong code. On register-verify the shop sets the custom
 * claims `wa_phone_verified` / `wa_phone` on the account (the app
 * force-refreshes its ID token to pick them up); on reset-verify it
 * puts a `reset_token` (Firebase custom token) in the doc instead.
 */
enum class OtpPurpose(val wire: String) {
    REGISTER("register"),
    RESET("reset"),
}

enum class OtpStatus(val wire: String) {
    PENDING("pending"),
    SENT("sent"),
    FAILED("failed"),
    VERIFIED("verified"),
    WRONG("wrong"),
    EXPIRED("expired"),
    LOCKED("locked"),
    CONSUMED("consumed"),
    UNKNOWN("");

    companion object {
        fun fromWire(raw: String?): OtpStatus =
            entries.firstOrNull { it.wire == raw?.trim()?.lowercase() } ?: UNKNOWN
    }
}

/** One snapshot of the customer's own customer_otp_requests doc. */
data class OtpRequestUpdate(
    val requestId: String,
    val status: OtpStatus,
    val customerMessage: String? = null,
    val attemptsLeft: Int? = null,
    val resetToken: String? = null,
)

object WhatsAppOtp {

    /** Resend is allowed again this long after a request is created. */
    const val RESEND_COOLDOWN_SECONDS = 60

    /** A request still "pending" after this long => shop may be offline. */
    const val WAITING_FOR_SHOP_AFTER_MS = 20_000L

    /** attempt_hash value for [code] against [requestId]: sha256 hex. */
    fun attemptHash(requestId: String, code: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest("$requestId:$code".toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    /**
     * Phone proven by ID-token [claims]: the WhatsApp claims the shop
     * sets (`wa_phone` when `wa_phone_verified` is true), falling back
     * to the legacy Firebase Phone Auth `phone_number` claim for
     * accounts verified by SMS before this switch. Null = unverified.
     */
    private fun waVerified(claims: Map<String, Any?>): Boolean =
        claims["wa_phone_verified"] == true ||
            (claims["wa_phone_verified"] as? String)?.equals("true", true) == true

    private fun legacyPhone(claims: Map<String, Any?>): String? =
        (claims["phone_number"] as? String)?.takeIf { it.isNotBlank() }

    fun verifiedPhoneFromClaims(claims: Map<String, Any?>): String? {
        val waPhone = (claims["wa_phone"] as? String)?.takeIf { it.isNotBlank() }
        if (waVerified(claims) && waPhone != null) return waPhone
        return legacyPhone(claims)
    }

    fun isPhoneVerified(claims: Map<String, Any?>): Boolean =
        waVerified(claims) || legacyPhone(claims) != null

    /** Seconds until resend is allowed; 0 when no request / cooldown over. */
    fun resendCooldownSeconds(requestedAtMs: Long, nowMs: Long): Int {
        if (requestedAtMs <= 0L) return 0
        val elapsedSeconds = ((nowMs - requestedAtMs) / 1000L).coerceAtLeast(0L)
        return (RESEND_COOLDOWN_SECONDS - elapsedSeconds).coerceAtLeast(0L).toInt()
    }

    /** True while the shop has not answered a request for >20 seconds. */
    fun isWaitingForShop(status: OtpStatus?, requestedAtMs: Long, nowMs: Long): Boolean =
        status == OtpStatus.PENDING && requestedAtMs > 0L &&
            nowMs - requestedAtMs > WAITING_FOR_SHOP_AFTER_MS

    /** True only when the shop has sent a code that can be checked. */
    fun canSubmitCode(status: OtpStatus?): Boolean =
        status == OtpStatus.SENT || status == OtpStatus.WRONG

    /**
     * The code field must stay tappable/typeable in every state
     * except while a request is in flight or already verified.
     * Gating entry on [canSubmitCode] (the 1.0.26 bug) left the
     * field disabled — looking dead and unclickable — exactly when
     * no code had arrived yet: PENDING while the shop had not sent,
     * null when resuming verification after login, and
     * FAILED/EXPIRED/LOCKED. Submission stays guarded separately
     * (ViewModel explains "waiting" / "request a new code"), so
     * letting the customer type early is safe.
     */
    fun isCodeEntryEnabled(status: OtpStatus?, authBusy: Boolean): Boolean =
        !authBusy && status != OtpStatus.VERIFIED && status != OtpStatus.CONSUMED
}
