package com.citypharmacy.customer

import com.citypharmacy.customer.data.PrescriptionFileRules
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.util.Base64
import kotlin.random.Random

/**
 * Pure-logic tests for the Firestore prescription relay: chunking
 * (600 KiB raw -> base64 docs under 900 KB), the 3 MB hard cap,
 * compression decision and dimension scaling. Constants must match
 * the desktop validator + firestore.rules.
 */
class PrescriptionRelayTest {

    @Test
    fun chunkCountMatchesServerContract() {
        assertEquals(1, PrescriptionFileRules.chunkCount(1))
        assertEquals(1, PrescriptionFileRules.chunkCount(600L * 1024))
        assertEquals(2, PrescriptionFileRules.chunkCount(600L * 1024 + 1))
        // 781 KB photo (the reported failure) fits in 2 chunks.
        assertEquals(2, PrescriptionFileRules.chunkCount(781L * 1024))
        assertEquals(6, PrescriptionFileRules.chunkCount(3L * 1024 * 1024))
        assertEquals(PrescriptionFileRules.MAX_CHUNKS, 6)
    }

    @Test
    fun base64ChunksRoundTripAndStayUnderDocLimit() {
        val bytes = Random(42).nextBytes(781 * 1024)
        val chunks = PrescriptionFileRules.base64Chunks(bytes)
        assertEquals(2, chunks.size)
        chunks.forEach { chunk ->
            // Base64 doc payload: ~800 KB max, under the 900 KB rules cap.
            assertTrue(chunk.length <= 819_200)
            assertTrue(!chunk.contains('\n'))
        }
        val reassembled = chunks.fold(ByteArray(0)) { acc, chunk ->
            acc + Base64.getDecoder().decode(chunk)
        }
        assertTrue(bytes.contentEquals(reassembled))
    }

    @Test
    fun base64ChunksRejectsOversizeAndEmpty() {
        try {
            PrescriptionFileRules.base64Chunks(ByteArray(3 * 1024 * 1024 + 1))
            fail("oversize must be rejected")
        } catch (expected: IllegalArgumentException) {
            // expected
        }
        try {
            PrescriptionFileRules.base64Chunks(ByteArray(0))
            fail("empty must be rejected")
        } catch (expected: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun sha256HexIsLowercaseHex() {
        // SHA-256("abc") well-known vector.
        assertEquals(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            PrescriptionFileRules.sha256Hex("abc".toByteArray()),
        )
    }

    @Test
    fun compressionDecisionKeepsSmallImagesOnly() {
        val keep = PrescriptionFileRules.CompressionDecision.KEEP_ORIGINAL
        val redo = PrescriptionFileRules.CompressionDecision.RECOMPRESS_JPEG
        assertEquals(keep, PrescriptionFileRules.compressionDecision(1600, 1200, 500_000))
        assertEquals(keep, PrescriptionFileRules.compressionDecision(2048, 2048, 1_200_000))
        // Too many pixels (typical camera photo) even if bytes are small.
        assertEquals(redo, PrescriptionFileRules.compressionDecision(4032, 3024, 781_000))
        // Within pixels but too many bytes (PNG screenshot/scan).
        assertEquals(redo, PrescriptionFileRules.compressionDecision(2000, 1500, 4_000_000))
        // Unknown dimensions never keep original blindly.
        assertEquals(redo, PrescriptionFileRules.compressionDecision(0, 0, 100_000))
    }

    @Test
    fun scaledDimensionsCapLongestSideKeepingAspect() {
        assertEquals(2048 to 1536, PrescriptionFileRules.scaledDimensions(4032, 3024))
        assertEquals(1536 to 2048, PrescriptionFileRules.scaledDimensions(3024, 4032))
        assertEquals(1600 to 1200, PrescriptionFileRules.scaledDimensions(1600, 1200))
        assertEquals(2048 to 2048, PrescriptionFileRules.scaledDimensions(2048, 2048))
    }

    @Test
    fun pdfAndRelayCapsAreHonestThreeMb() {
        assertEquals(3L * 1024 * 1024, PrescriptionFileRules.MAX_PDF_BYTES)
        assertEquals(3L * 1024 * 1024, PrescriptionFileRules.MAX_RELAY_BYTES)
        assertEquals(600 * 1024, PrescriptionFileRules.CHUNK_RAW_BYTES)
    }
}
