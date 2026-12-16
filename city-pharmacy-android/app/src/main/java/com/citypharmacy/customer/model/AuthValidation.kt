package com.citypharmacy.customer.model

/**
 * Pure validation/normalisation for customer accounts (unit-tested).
 *
 * Account identity is the mobile number. Firebase email/password auth
 * needs an email, so the login credential uses a synthetic internal
 * email derived from the number (never shown, never mailed); the
 * customer's real email, when given, is stored on their profile as a
 * contact email. Phone ownership is proven with a WhatsApp OTP sent
 * by the shop PC (see WhatsAppOtp; no Firebase Phone Auth / SMS),
 * landing as wa_phone_verified/wa_phone claims on the same uid, so
 * orders placed anonymously before registering stay attached.
 */
object AuthValidation {

    /**
     * Normalises a Pakistani mobile number to E.164 (+923XXXXXXXXX).
     * Accepts 0300 1234567, 923001234567, +92-300-1234567, 3001234567.
     * Returns null when it is not a plausible PK mobile (03xx series).
     */
    fun normalizePkMobile(raw: String): String? {
        var digits = raw.filter { it.isDigit() }
        if (digits.startsWith("0092")) digits = digits.drop(2)
        val national = when {
            digits.startsWith("92") && digits.length == 12 -> digits.drop(2)
            digits.startsWith("0") && digits.length == 11 -> digits.drop(1)
            digits.length == 10 -> digits
            else -> return null
        }
        // PK mobile national number: 3XX + 7 digits.
        if (national.length != 10 || !national.startsWith("3")) return null
        return "+92$national"
    }

    /** Synthetic internal login email for a normalised +92 number. */
    fun syntheticEmail(e164: String): String =
        e164.filter { it.isDigit() } + "@phone.citypharmacy.app"

    fun isValidOptionalEmail(raw: String): Boolean {
        val email = raw.trim()
        if (email.isEmpty()) return true
        return Regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]{2,}$").matches(email)
    }

    /** Password rule: at least 8 characters with a letter and a digit. */
    fun passwordProblem(password: String): String? = when {
        password.length < 8 -> "Password must be at least 8 characters."
        password.none { it.isLetter() } -> "Password must contain a letter."
        password.none { it.isDigit() } -> "Password must contain a number."
        else -> null
    }

    fun isValidOtp(code: String): Boolean =
        code.length == 6 && code.all { it.isDigit() }
}

/** Signed-in customer account (registered, phone-verified). */
data class CustomerAccount(
    val uid: String,
    val name: String = "",
    val phoneE164: String = "",
    val email: String = "",          // optional contact email
    val phoneVerified: Boolean = false,
)
