package com.citypharmacy.customer

import com.citypharmacy.customer.model.OtpPurpose
import com.citypharmacy.customer.model.OtpStatus
import com.citypharmacy.customer.model.WhatsAppOtp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WhatsAppOtpTest {

    @Test fun attemptHashIsSha256OfRequestIdColonCode() {
        // sha256("request-123:482917"), computed independently.
        assertEquals(
            "e70a2d021011c56778132b34aabd150f8763d69c3c30e2f17c7e49a9451be893",
            WhatsAppOtp.attemptHash("request-123", "482917"),
        )
        assertEquals(
            "71f79ddc5dba7d98fd09ade46f1d21c8c1ea9965b2acc9b4ccaf41fba8dd808e",
            WhatsAppOtp.attemptHash("abc", "123456"),
        )
        // Bound to the request: same code, different request, different hash.
        assertTrue(
            WhatsAppOtp.attemptHash("request-123", "482917") !=
                WhatsAppOtp.attemptHash("request-124", "482917")
        )
        assertEquals(64, WhatsAppOtp.attemptHash("r", "000000").length)
    }

    @Test fun purposeAndStatusWireValues() {
        assertEquals("register", OtpPurpose.REGISTER.wire)
        assertEquals("reset", OtpPurpose.RESET.wire)
        assertEquals(OtpStatus.PENDING, OtpStatus.fromWire("pending"))
        assertEquals(OtpStatus.SENT, OtpStatus.fromWire("sent"))
        assertEquals(OtpStatus.FAILED, OtpStatus.fromWire("failed"))
        assertEquals(OtpStatus.VERIFIED, OtpStatus.fromWire("verified"))
        assertEquals(OtpStatus.EXPIRED, OtpStatus.fromWire("expired"))
        assertEquals(OtpStatus.LOCKED, OtpStatus.fromWire("locked"))
        assertEquals(OtpStatus.WRONG, OtpStatus.fromWire("wrong"))
        assertEquals(OtpStatus.CONSUMED, OtpStatus.fromWire("consumed"))
        assertEquals(OtpStatus.UNKNOWN, OtpStatus.fromWire("something-else"))
        assertEquals(OtpStatus.UNKNOWN, OtpStatus.fromWire(null))
    }

    @Test fun whatsAppClaimsVerifyPhone() {
        val claims = mapOf<String, Any?>(
            "wa_phone_verified" to true,
            "wa_phone" to "+923001234567",
        )
        assertTrue(WhatsAppOtp.isPhoneVerified(claims))
        assertEquals("+923001234567", WhatsAppOtp.verifiedPhoneFromClaims(claims))
    }

    @Test fun legacyPhoneNumberClaimStillVerifies() {
        val claims = mapOf<String, Any?>("phone_number" to "+923001234567")
        assertTrue(WhatsAppOtp.isPhoneVerified(claims))
        assertEquals("+923001234567", WhatsAppOtp.verifiedPhoneFromClaims(claims))
    }

    @Test fun unverifiedClaimsDoNotVerify() {
        assertFalse(WhatsAppOtp.isPhoneVerified(emptyMap()))
        assertNull(WhatsAppOtp.verifiedPhoneFromClaims(emptyMap()))
        // wa_phone alone (shop has not marked it verified) is not proof.
        val claims = mapOf<String, Any?>(
            "wa_phone_verified" to false,
            "wa_phone" to "+923001234567",
        )
        assertFalse(WhatsAppOtp.isPhoneVerified(claims))
        assertNull(WhatsAppOtp.verifiedPhoneFromClaims(claims))
    }

    @Test fun whatsAppPhoneWinsOverLegacy() {
        val claims = mapOf<String, Any?>(
            "wa_phone_verified" to true,
            "wa_phone" to "+923009999999",
            "phone_number" to "+923001234567",
        )
        assertEquals("+923009999999", WhatsAppOtp.verifiedPhoneFromClaims(claims))
    }

    @Test fun resendCooldownIsSixtySeconds() {
        val requestedAt = 1_000_000L
        assertEquals(60, WhatsAppOtp.resendCooldownSeconds(requestedAt, requestedAt))
        assertEquals(30, WhatsAppOtp.resendCooldownSeconds(requestedAt, requestedAt + 30_000))
        assertEquals(1, WhatsAppOtp.resendCooldownSeconds(requestedAt, requestedAt + 59_000))
        assertEquals(0, WhatsAppOtp.resendCooldownSeconds(requestedAt, requestedAt + 60_000))
        assertEquals(0, WhatsAppOtp.resendCooldownSeconds(requestedAt, requestedAt + 600_000))
        // No request yet: resend/send is available immediately.
        assertEquals(0, WhatsAppOtp.resendCooldownSeconds(0L, requestedAt))
    }

    @Test fun codeFieldStaysTappableBeforeCodeArrives() {
        // 1.0.26 regression: entry was gated on SENT/WRONG, so while
        // no WhatsApp code had arrived the field was disabled and
        // could not be tapped at all.
        assertTrue(WhatsAppOtp.isCodeEntryEnabled(null, authBusy = false))
        assertTrue(WhatsAppOtp.isCodeEntryEnabled(OtpStatus.PENDING, authBusy = false))
        assertTrue(WhatsAppOtp.isCodeEntryEnabled(OtpStatus.FAILED, authBusy = false))
        assertTrue(WhatsAppOtp.isCodeEntryEnabled(OtpStatus.EXPIRED, authBusy = false))
        assertTrue(WhatsAppOtp.isCodeEntryEnabled(OtpStatus.LOCKED, authBusy = false))
        assertTrue(WhatsAppOtp.isCodeEntryEnabled(OtpStatus.SENT, authBusy = false))
        assertTrue(WhatsAppOtp.isCodeEntryEnabled(OtpStatus.WRONG, authBusy = false))
        // Only an in-flight request or a finished verification locks it.
        assertFalse(WhatsAppOtp.isCodeEntryEnabled(OtpStatus.SENT, authBusy = true))
        assertFalse(WhatsAppOtp.isCodeEntryEnabled(OtpStatus.VERIFIED, authBusy = false))
        assertFalse(WhatsAppOtp.isCodeEntryEnabled(OtpStatus.CONSUMED, authBusy = false))
    }

    @Test fun onlySentOrWrongCodeCanBeSubmitted() {
        assertTrue(WhatsAppOtp.canSubmitCode(OtpStatus.SENT))
        assertTrue(WhatsAppOtp.canSubmitCode(OtpStatus.WRONG))
        assertFalse(WhatsAppOtp.canSubmitCode(null))
        assertFalse(WhatsAppOtp.canSubmitCode(OtpStatus.PENDING))
        assertFalse(WhatsAppOtp.canSubmitCode(OtpStatus.FAILED))
        assertFalse(WhatsAppOtp.canSubmitCode(OtpStatus.EXPIRED))
        assertFalse(WhatsAppOtp.canSubmitCode(OtpStatus.LOCKED))
        assertFalse(WhatsAppOtp.canSubmitCode(OtpStatus.VERIFIED))
    }

    @Test fun waitingForShopAfterTwentySecondsPending() {
        val requestedAt = 1_000_000L
        assertFalse(
            WhatsAppOtp.isWaitingForShop(OtpStatus.PENDING, requestedAt, requestedAt + 20_000)
        )
        assertTrue(
            WhatsAppOtp.isWaitingForShop(OtpStatus.PENDING, requestedAt, requestedAt + 20_001)
        )
        // Once the shop answers, it is no longer "waiting".
        assertFalse(
            WhatsAppOtp.isWaitingForShop(OtpStatus.SENT, requestedAt, requestedAt + 120_000)
        )
        assertFalse(
            WhatsAppOtp.isWaitingForShop(OtpStatus.FAILED, requestedAt, requestedAt + 120_000)
        )
        assertFalse(WhatsAppOtp.isWaitingForShop(null, 0L, requestedAt))
    }
}
