package com.citypharmacy.customer.data

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.File

/**
 * Prescription attachment rules, enforced on-device before upload and
 * mirrored in storage.rules.example so a tampered client cannot bypass
 * them: JPG/PNG/WebP/PDF only, max 10 MB each, max 5 files per order.
 */
object PrescriptionFileRules {
    const val MAX_FILES = 5
    const val MAX_SIZE_BYTES: Long = 10L * 1024L * 1024L // 10 MB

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
 * type is not JPG/PNG/WebP/PDF, the file is empty, or it is over 10 MB.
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
    val sizeBytes = when {
        reportedSize != null && reportedSize!! > PrescriptionFileRules.MAX_SIZE_BYTES ->
            throw IllegalArgumentException(
                "\"$fileName\" is ${PrescriptionFileRules.formatSize(reportedSize!!)}. " +
                    "Each prescription file must be 10 MB or smaller."
            )
        reportedSize != null && reportedSize!! > 0L -> reportedSize!!
        else -> countStreamBytes(context, uri, fileName)
    }
    if (sizeBytes <= 0L) {
        throw IllegalArgumentException("\"$fileName\" appears to be empty. Please attach it again.")
    }
    return PickedPrescriptionFile(uri, fileName, contentType, sizeBytes)
}

private fun countStreamBytes(context: Context, uri: Uri, fileName: String): Long {
    val input = context.contentResolver.openInputStream(uri)
        ?: throw IllegalArgumentException("Could not read \"$fileName\". Please attach it again.")
    var total = 0L
    input.use { stream ->
        val buffer = ByteArray(8192)
        while (true) {
            val read = stream.read(buffer)
            if (read < 0) break
            total += read
            if (total > PrescriptionFileRules.MAX_SIZE_BYTES) {
                throw IllegalArgumentException(
                    "\"$fileName\" is over 10 MB. Each prescription file must be 10 MB or smaller."
                )
            }
        }
    }
    return total
}
