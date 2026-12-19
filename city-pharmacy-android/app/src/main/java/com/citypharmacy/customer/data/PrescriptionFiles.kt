package com.citypharmacy.customer.data

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.provider.OpenableColumns
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.Base64
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Prescription attachment rules, enforced on-device before upload and
 * mirrored in firestore.rules + the desktop validator so a tampered
 * client cannot bypass them: JPG/PNG/WebP/PDF only, max 5 files.
 *
 * Uploads go through a Firestore chunked-base64 relay (2026-12-19),
 * NOT Firebase Storage: Storage needs a Blaze plan / provisioned
 * bucket the shop does not have, so uploads failed with "Object does
 * not exist at location". Images are compressed on-device (max
 * [IMAGE_MAX_DIMENSION]px, JPEG quality steps, target
 * [IMAGE_TARGET_BYTES]) so a readable prescription photo is usually
 * well under 1 MB; PDFs cannot be recompressed, so they are capped
 * honestly at [MAX_PDF_BYTES]. Hard relay cap [MAX_RELAY_BYTES] in
 * [CHUNK_RAW_BYTES] raw-byte chunks (base64 doc ~800 KB, safely under
 * Firestore's 1 MiB document limit). These constants MUST match
 * server customerAppPrescriptions.js and firestore.rules.
 */
object PrescriptionFileRules {
    const val MAX_FILES = 5

    /** Picked image cap before compression (camera photos can be big). */
    const val MAX_SIZE_BYTES: Long = 10L * 1024L * 1024L // 10 MB

    /** PDF cap: PDFs upload as-is, so this is the honest limit. */
    const val MAX_PDF_BYTES: Long = 3L * 1024L * 1024L // 3 MB

    /** Hard cap for any relayed file after compression. */
    const val MAX_RELAY_BYTES: Long = 3L * 1024L * 1024L // 3 MB

    /** Raw bytes per Firestore chunk doc (base64 -> ~800 KB doc). */
    const val CHUNK_RAW_BYTES: Int = 600 * 1024 // 600 KiB
    const val MAX_CHUNKS: Int = 6 // ceil(3 MiB / 600 KiB)

    /** Longest image side after compression — readable, not huge. */
    const val IMAGE_MAX_DIMENSION: Int = 2048

    /** Compression aims at or below this; quality steps down to fit. */
    const val IMAGE_TARGET_BYTES: Long = 1200L * 1024L // ~1.2 MB
    val JPEG_QUALITY_STEPS: List<Int> = listOf(82, 72, 62, 52)

    fun chunkCount(sizeBytes: Long): Int =
        ((sizeBytes + CHUNK_RAW_BYTES - 1) / CHUNK_RAW_BYTES).toInt()

    /** Base64 (no wrapping) chunk strings, in order, for [bytes]. */
    fun base64Chunks(bytes: ByteArray): List<String> {
        require(bytes.isNotEmpty()) { "Cannot chunk an empty prescription file." }
        require(bytes.size.toLong() <= MAX_RELAY_BYTES) {
            "Prescription file is over the 3 MB relay limit."
        }
        val encoder = Base64.getEncoder()
        return (0 until chunkCount(bytes.size.toLong())).map { index ->
            val from = index * CHUNK_RAW_BYTES
            val to = minOf(from + CHUNK_RAW_BYTES, bytes.size)
            encoder.encodeToString(bytes.copyOfRange(from, to))
        }
    }

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it) }

    enum class CompressionDecision { KEEP_ORIGINAL, RECOMPRESS_JPEG }

    /**
     * Pure decision (unit-tested): keep the original bytes only when
     * the image is already small AND within the dimension cap;
     * otherwise recompress to JPEG. PDFs never reach here.
     */
    fun compressionDecision(
        width: Int,
        height: Int,
        sizeBytes: Long,
    ): CompressionDecision =
        if (width in 1..IMAGE_MAX_DIMENSION &&
            height in 1..IMAGE_MAX_DIMENSION &&
            sizeBytes in 1..IMAGE_TARGET_BYTES
        ) CompressionDecision.KEEP_ORIGINAL
        else CompressionDecision.RECOMPRESS_JPEG

    /** Scaled (width, height) fitting [IMAGE_MAX_DIMENSION], aspect kept. */
    fun scaledDimensions(width: Int, height: Int): Pair<Int, Int> {
        val longest = max(width, height)
        if (longest <= IMAGE_MAX_DIMENSION || longest <= 0) return width to height
        val scale = IMAGE_MAX_DIMENSION.toDouble() / longest
        return max(1, (width * scale).roundToInt()) to
            max(1, (height * scale).roundToInt())
    }

    /** Allowed content type -> canonical file extension. */
    val ALLOWED_CONTENT_TYPES: Map<String, String> = mapOf(
        "image/jpeg" to "jpg",
        "image/png" to "png",
        "image/webp" to "webp",
        "application/pdf" to "pdf",
    )

    fun normalizeContentType(raw: String?): String? =
        when (val type = raw?.lowercase()?.substringBefore(';')?.trim()) {
            "image/jpg" -> "image/jpeg"
            else -> type
        }

    /**
     * Storage-safe file name: keep [A-Za-z0-9._-], collapse everything
     * else to "_", and force the canonical extension for [contentType]
     * (a picker name like "IMG 2026" or "scan.PNG" becomes
     * "IMG_2026.jpg" / "scan.png"). The result is both the suffix of the
     * storage path and the order's `file_name`.
     */
    fun sanitizedFileName(displayName: String?, contentType: String): String {
        val extension = ALLOWED_CONTENT_TYPES[contentType] ?: "bin"
        val base = (displayName ?: "prescription")
            .substringBeforeLast('.', displayName ?: "prescription")
            .replace(Regex("[^A-Za-z0-9._-]+"), "_")
            .trim('_', '.')
            .take(80)
            .trim('_', '.')
            .ifBlank { "prescription" }
        return "$base.$extension"
    }

    fun formatSize(sizeBytes: Long): String = when {
        sizeBytes < 1024L -> "$sizeBytes B"
        sizeBytes < 1024L * 1024L -> "%.0f KB".format(sizeBytes / 1024.0)
        else -> "%.1f MB".format(sizeBytes / (1024.0 * 1024.0))
    }
}

/** A picked/captured file that passed [inspectPrescriptionFile]. */
data class PickedPrescriptionFile(
    val uri: Uri,
    val fileName: String,    // sanitised, canonical extension
    val contentType: String, // one of PrescriptionFileRules.ALLOWED_CONTENT_TYPES
    val sizeBytes: Long,
)

/**
 * Validates one camera/gallery/PDF result. Throws
 * [IllegalArgumentException] with a customer-readable message when the
 * type is not JPG/PNG/WebP/PDF, the file is empty, an image is over
 * 10 MB (before compression), or a PDF is over 3 MB (PDFs upload
 * as-is through the relay, so 3 MB is the honest cap).
 * Call from a background dispatcher: when the provider does not report
 * a size, the stream is counted (capped just past the limit).
 */
fun inspectPrescriptionFile(
    context: Context,
    uri: Uri,
    fallbackName: String? = null,
    fallbackContentType: String? = null,
): PickedPrescriptionFile {
    val resolver = context.contentResolver
    val contentType = PrescriptionFileRules.normalizeContentType(
        resolver.getType(uri) ?: fallbackContentType
    )
    if (contentType == null || contentType !in PrescriptionFileRules.ALLOWED_CONTENT_TYPES) {
        throw IllegalArgumentException(
            "That file type is not accepted. Attach a JPG, PNG, WebP or PDF prescription."
        )
    }

    var displayName: String? = null
    var reportedSize: Long? = null
    runCatching {
        resolver.query(
            uri,
            arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
            null, null, null,
        )?.use { cursor ->
            if (cursor.moveToFirst()) {
                val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (nameIndex >= 0 && !cursor.isNull(nameIndex)) {
                    displayName = cursor.getString(nameIndex)
                }
                val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (sizeIndex >= 0 && !cursor.isNull(sizeIndex)) {
                    reportedSize = cursor.getLong(sizeIndex)
                }
            }
        }
    }
    if (reportedSize == null && uri.scheme == "file") {
        reportedSize = uri.path?.let { File(it).length() }
    }

    val fileName = PrescriptionFileRules.sanitizedFileName(
        displayName ?: fallbackName, contentType
    )
    val limitBytes = if (contentType == "application/pdf") {
        PrescriptionFileRules.MAX_PDF_BYTES
    } else {
        PrescriptionFileRules.MAX_SIZE_BYTES
    }
    val limitLabel = if (contentType == "application/pdf") {
        "PDF prescriptions must be 3 MB or smaller. Please attach a " +
            "smaller PDF, or attach a clear photo of the prescription instead."
    } else {
        "Each prescription photo must be 10 MB or smaller."
    }
    val sizeBytes = when {
        reportedSize != null && reportedSize!! > limitBytes ->
            throw IllegalArgumentException(
                "\"$fileName\" is ${PrescriptionFileRules.formatSize(reportedSize!!)}. " +
                    limitLabel
            )
        reportedSize != null && reportedSize!! > 0L -> reportedSize!!
        else -> countStreamBytes(context, uri, fileName, limitBytes, limitLabel)
    }
    if (sizeBytes <= 0L) {
        throw IllegalArgumentException("\"$fileName\" appears to be empty. Please attach it again.")
    }
    return PickedPrescriptionFile(uri, fileName, contentType, sizeBytes)
}

private fun countStreamBytes(
    context: Context,
    uri: Uri,
    fileName: String,
    limitBytes: Long,
    limitLabel: String,
): Long {
    val input = context.contentResolver.openInputStream(uri)
        ?: throw IllegalArgumentException("Could not read \"$fileName\". Please attach it again.")
    var total = 0L
    input.use { stream ->
        val buffer = ByteArray(8192)
        while (true) {
            val read = stream.read(buffer)
            if (read < 0) break
            total += read
            if (total > limitBytes) {
                throw IllegalArgumentException(
                    "\"$fileName\" is over ${PrescriptionFileRules.formatSize(limitBytes)}. " +
                        limitLabel
                )
            }
        }
    }
    return total
}

/**
 * A prescription upload failure whose message is already
 * customer-readable and specific (too large, unreadable photo, rules
 * not set up, no connection, quota...). The UI shows it as-is instead
 * of a generic "check your internet".
 */
class PrescriptionUploadException(message: String, cause: Throwable? = null) :
    Exception(message, cause)

/** Cancellation handle for one in-flight relay upload. */
class PrescriptionUploadHandle {
    @Volatile
    var cancelled: Boolean = false
        private set

    fun cancel() {
        cancelled = true
    }
}

/** Bytes ready for the Firestore relay, after any compression. */
data class PreparedPrescription(
    val bytes: ByteArray,
    val fileName: String,    // extension matches [contentType] (.jpg if recompressed)
    val contentType: String,
) {
    override fun equals(other: Any?): Boolean =
        other is PreparedPrescription && bytes.contentEquals(other.bytes) &&
            fileName == other.fileName && contentType == other.contentType

    override fun hashCode(): Int =
        31 * (31 * bytes.contentHashCode() + fileName.hashCode()) +
            contentType.hashCode()
}

/**
 * Reads the picked file and prepares relay bytes: PDFs as-is (3 MB
 * cap, clear error over it); images kept as-is when already small,
 * otherwise decoded (EXIF rotation honoured), scaled to
 * [PrescriptionFileRules.IMAGE_MAX_DIMENSION]px and JPEG-compressed
 * through the quality steps until at/under the target size (the last
 * step is accepted up to the 3 MB hard cap). Throws
 * [PrescriptionUploadException] with a specific customer message.
 * Call from a background dispatcher.
 */
fun preparePrescriptionBytes(
    context: Context,
    uri: Uri,
    fileName: String,
    contentType: String,
): PreparedPrescription {
    val readCap = if (contentType == "application/pdf") {
        PrescriptionFileRules.MAX_PDF_BYTES
    } else {
        PrescriptionFileRules.MAX_SIZE_BYTES
    }
    val original = readBytesCapped(context, uri, fileName, readCap, contentType)
    if (original.isEmpty()) {
        throw PrescriptionUploadException(
            "\"$fileName\" appears to be empty. Please attach it again."
        )
    }
    if (contentType == "application/pdf") {
        return PreparedPrescription(original, fileName, contentType)
    }

    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(original, 0, original.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
        throw PrescriptionUploadException(
            "\"$fileName\" could not be read as a photo. Please attach a " +
                "clear JPG, PNG or WebP photo, or a PDF of the prescription."
        )
    }
    if (PrescriptionFileRules.compressionDecision(
            bounds.outWidth, bounds.outHeight, original.size.toLong()
        ) == PrescriptionFileRules.CompressionDecision.KEEP_ORIGINAL
    ) {
        return PreparedPrescription(original, fileName, contentType)
    }

    // Decode downsampled near the target size first (memory), then
    // exact-scale; a 50 MP camera photo never loads at full size.
    var sample = 1
    while (max(bounds.outWidth, bounds.outHeight) / (sample * 2) >=
        PrescriptionFileRules.IMAGE_MAX_DIMENSION
    ) {
        sample *= 2
    }
    val decoded = BitmapFactory.decodeByteArray(
        original, 0, original.size,
        BitmapFactory.Options().apply { inSampleSize = sample },
    ) ?: throw PrescriptionUploadException(
        "\"$fileName\" could not be read as a photo. Please attach a " +
            "clear JPG, PNG or WebP photo, or a PDF of the prescription."
    )
    val rotated = applyExifRotation(original, decoded)
    val (targetW, targetH) =
        PrescriptionFileRules.scaledDimensions(rotated.width, rotated.height)
    val scaled = if (targetW == rotated.width && targetH == rotated.height) {
        rotated
    } else {
        Bitmap.createScaledBitmap(rotated, targetW, targetH, true)
    }

    var best: ByteArray? = null
    for (quality in PrescriptionFileRules.JPEG_QUALITY_STEPS) {
        val out = ByteArrayOutputStream()
        if (!scaled.compress(Bitmap.CompressFormat.JPEG, quality, out)) break
        val bytes = out.toByteArray()
        best = bytes
        if (bytes.size.toLong() <= PrescriptionFileRules.IMAGE_TARGET_BYTES) break
    }
    val compressed = best ?: throw PrescriptionUploadException(
        "\"$fileName\" could not be prepared for upload. Please attach " +
            "the prescription again, or attach it as a PDF."
    )
    if (compressed.size.toLong() > PrescriptionFileRules.MAX_RELAY_BYTES) {
        throw PrescriptionUploadException(
            "\"$fileName\" is still ${PrescriptionFileRules.formatSize(compressed.size.toLong())} " +
                "after compression (limit 3 MB). Please attach a clearer, " +
                "closer photo of just the prescription page."
        )
    }
    val jpgName = PrescriptionFileRules.sanitizedFileName(fileName, "image/jpeg")
    return PreparedPrescription(compressed, jpgName, "image/jpeg")
}

private fun readBytesCapped(
    context: Context,
    uri: Uri,
    fileName: String,
    capBytes: Long,
    contentType: String,
): ByteArray {
    val input = try {
        context.contentResolver.openInputStream(uri)
    } catch (e: Exception) {
        throw PrescriptionUploadException(
            "Could not read \"$fileName\". Please attach it again.", e
        )
    } ?: throw PrescriptionUploadException(
        "Could not read \"$fileName\". Please attach it again."
    )
    val out = ByteArrayOutputStream()
    input.use { stream ->
        val buffer = ByteArray(64 * 1024)
        var total = 0L
        while (true) {
            val read = stream.read(buffer)
            if (read < 0) break
            total += read
            if (total > capBytes) {
                throw PrescriptionUploadException(
                    if (contentType == "application/pdf") {
                        "\"$fileName\" is over 3 MB. PDF prescriptions must be " +
                            "3 MB or smaller — please attach a smaller PDF, or a " +
                            "clear photo of the prescription instead."
                    } else {
                        "\"$fileName\" is over 10 MB. Each prescription photo " +
                            "must be 10 MB or smaller."
                    }
                )
            }
            out.write(buffer, 0, read)
        }
    }
    return out.toByteArray()
}

/** Rotates a decoded JPEG per its EXIF orientation (camera photos). */
private fun applyExifRotation(jpegBytes: ByteArray, bitmap: Bitmap): Bitmap {
    val orientation = try {
        ExifInterface(jpegBytes.inputStream())
            .getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
    } catch (e: Exception) {
        ExifInterface.ORIENTATION_NORMAL
    }
    val matrix = Matrix()
    when (orientation) {
        ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
        ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
        ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
        ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
        ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
        else -> return bitmap
    }
    return try {
        Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
    } catch (e: Exception) {
        bitmap
    }
}
