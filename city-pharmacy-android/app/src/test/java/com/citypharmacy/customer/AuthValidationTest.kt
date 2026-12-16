package com.citypharmacy.customer

import com.citypharmacy.customer.model.AuthValidation
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthValidationTest {
    @Test fun normalizesPkMobiles() {
        assertEquals("+923001234567", AuthValidation.normalizePkMobile("0300 1234567"))
        assertEquals("+923001234567", AuthValidation.normalizePkMobile("+92-300-1234567"))
        assertEquals("+923001234567", AuthValidation.normalizePkMobile("923001234567"))
        assertEquals("+923001234567", AuthValidation.normalizePkMobile("3001234567"))
        assertEquals("+923455062036", AuthValidation.normalizePkMobile("0345-5062036"))
    }

    @Test fun rejectsNonMobiles() {
        assertNull(AuthValidation.normalizePkMobile("123"))
        assertNull(AuthValidation.normalizePkMobile("04235781234")) // landline
        assertNull(AuthValidation.normalizePkMobile(""))
        assertNull(AuthValidation.normalizePkMobile("+14155552671"))
    }

    @Test fun syntheticEmailStable() {
        assertEquals(
            "923001234567@phone.citypharmacy.app",
            AuthValidation.syntheticEmail("+923001234567")
        )
    }

    @Test fun passwordRules() {
        assertTrue(AuthValidation.passwordProblem("abc12345") == null)
        assertTrue(AuthValidation.passwordProblem("short1") != null)
        assertTrue(AuthValidation.passwordProblem("onlyletters") != null)
        assertTrue(AuthValidation.passwordProblem("12345678") != null)
    }

    @Test fun optionalEmailAndOtp() {
        assertTrue(AuthValidation.isValidOptionalEmail(""))
        assertTrue(AuthValidation.isValidOptionalEmail("a@b.com"))
        assertFalse(AuthValidation.isValidOptionalEmail("a@b"))
        assertTrue(AuthValidation.isValidOtp("123456"))
        assertFalse(AuthValidation.isValidOtp("12345"))
        assertFalse(AuthValidation.isValidOtp("12345a"))
    }
}
