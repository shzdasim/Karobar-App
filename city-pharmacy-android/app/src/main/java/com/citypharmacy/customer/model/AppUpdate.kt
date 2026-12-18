package com.citypharmacy.customer.model

import java.security.MessageDigest

/**
 * In-app update model: everything about deciding "is there a newer City
 * Pharmacy Android build, and where is its APK" that does not need Android.
 *
 * Source of truth is the stable GitHub release the CI already publishes
 * (tag `city-pharmacy-android-latest`, release name
 * "City Pharmacy Android 1.0.<run>", asset `CityPharmacy-Android.apk`).
 * versionCode is the CI run number and versionName is `1.0.<run>`, so the
 * third component of the version name IS the version code to compare
 * against the installed app. No extra manifest/workflow change is needed.
 *
 * Parsing uses a small self-contained JSON reader instead of org.json:
 * org.json is an Android framework stub that throws in JVM unit tests, and
 * pulling in a JSON dependency just for one release payload is not worth
 * it. The reader handles the full JSON grammar GitHub emits (objects,
 * arrays, strings with escapes, numbers, booleans, null) and returns null
 * on anything malformed — a broken payload simply means "no update".
 */
data class AppUpdateInfo(
    /** e.g. "1.0.42" */
    val versionName: String,
    /** CI run number; compared against the installed longVersionCode. */
    val versionCode: Long,
    /** Release body ("what's new"), trimmed and length-capped; may be "". */
    val whatsNew: String,
    /** browser_download_url of the APK asset. */
    val apkUrl: String,
    /** Asset size in bytes when GitHub reports it. */
    val apkSizeBytes: Long?,
    /** Raw asset digest, e.g. "sha256:<hex>", when GitHub reports it. */
    val apkDigest: String?,
)

object AppUpdate {

    /** Stable release the Android CI overwrites on every build. */
    const val RELEASE_API_URL =
        "https://api.github.com/repos/shzdasim/Karobar-App/releases/tags/city-pharmacy-android-latest"

    const val APK_ASSET_NAME = "CityPharmacy-Android.apk"

    private const val MAX_WHATS_NEW_CHARS = 2_000

    private val VERSION_PATTERN = Regex("""(\d+)\.(\d+)\.(\d+)""")

    /**
     * Extracts (versionName, versionCode) from text containing a
     * `major.minor.run` version, e.g. "City Pharmacy Android 1.0.42" ->
     * ("1.0.42", 42). The run component is the versionCode by CI
     * convention. Returns null when no such version is present.
     */
    fun versionFromText(text: String?): Pair<String, Long>? {
        if (text.isNullOrBlank()) return null
        val match = VERSION_PATTERN.find(text) ?: return null
        val run = match.groupValues[3].toLongOrNull() ?: return null
        if (run <= 0L) return null
        return match.value to run
    }

    /** True only when [info] is strictly newer than the installed build. */
    fun isUpdateAvailable(currentVersionCode: Long, info: AppUpdateInfo?): Boolean =
        info != null && info.versionCode > currentVersionCode

    /**
     * Parses a GitHub "get release by tag" payload. Returns null — meaning
     * "no update to offer" — for malformed JSON, a missing/unversioned
     * release name, or a release with no downloadable APK asset. Never
     * throws.
     */
    fun parseRelease(json: String?): AppUpdateInfo? {
        if (json.isNullOrBlank()) return null
        val root = MiniJson.parse(json) as? Map<*, *> ?: return null

        val assets = (root["assets"] as? List<*>)?.filterIsInstance<Map<*, *>>()
            ?: return null
        val apk = assets.firstOrNull { it["name"] == APK_ASSET_NAME }
            ?: assets.firstOrNull {
                (it["name"] as? String)?.endsWith(".apk", ignoreCase = true) == true
            }
            ?: return null
        val apkUrl = (apk["browser_download_url"] as? String)
            ?.takeIf { it.startsWith("https://") } ?: return null

        // Version: release name first ("City Pharmacy Android 1.0.42"),
        // then the asset name, then the tag.
        val version = versionFromText(root["name"] as? String)
            ?: versionFromText(apk["name"] as? String)
            ?: versionFromText(root["tag_name"] as? String)
            ?: return null

        return AppUpdateInfo(
            versionName = version.first,
            versionCode = version.second,
            whatsNew = trimWhatsNew(root["body"] as? String),
            apkUrl = apkUrl,
            apkSizeBytes = (apk["size"] as? Number)?.toLong()?.takeIf { it > 0L },
            apkDigest = (apk["digest"] as? String)?.takeIf { it.isNotBlank() },
        )
    }

    /** Trims the release body for display; caps runaway notes. */
    fun trimWhatsNew(body: String?): String {
        val text = body?.trim().orEmpty()
        if (text.length <= MAX_WHATS_NEW_CHARS) return text
        return text.take(MAX_WHATS_NEW_CHARS).trimEnd() + "…"
    }

    /** Lowercase hex SHA-256 of [bytes]. */
    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(it) }

    /**
     * Checks a downloaded APK's [actualSha256Hex] against the asset
     * [digestField] GitHub reported ("sha256:<hex>").
     *
     * No digest, or a digest in a format we do not recognise, counts as
     * "nothing to verify against" and passes — the HTTPS download from
     * GitHub is still the trust anchor, and a future digest-format change
     * must not brick updates. A recognised SHA-256 that does not match
     * fails: the caller must delete the file and not install it.
     */
    fun digestMatches(digestField: String?, actualSha256Hex: String): Boolean {
        val expected = expectedSha256(digestField) ?: return true
        return expected.equals(actualSha256Hex.trim(), ignoreCase = true)
    }

    /** The hex part of a "sha256:<hex>" digest field, or null if absent/foreign. */
    fun expectedSha256(digestField: String?): String? {
        val field = digestField?.trim().orEmpty()
        if (!field.startsWith("sha256:", ignoreCase = true)) return null
        val hex = field.substringAfter(':').trim()
        return hex.takeIf { it.length == 64 && it.all { c -> c in '0'..'9' || c in 'a'..'f' || c in 'A'..'F' } }
    }
}

/**
 * Minimal JSON reader producing Map<String, Any?> / List<Any?> / String /
 * Double / Boolean / null. Returns null on any malformed input instead of
 * throwing, so callers can treat garbage as "no data". Numbers come back
 * as Double; asset sizes (tens of MB) are exact in a Double.
 */
internal object MiniJson {

    fun parse(text: String): Any? {
        val parser = Parser(text)
        val value = parser.readValue() ?: return null
        parser.skipWhitespace()
        return if (parser.atEnd()) value else null
    }

    private class Parser(private val text: String) {
        private var pos = 0

        fun atEnd(): Boolean = pos >= text.length

        fun skipWhitespace() {
            while (pos < text.length && text[pos] in " \t\n\r") pos++
        }

        fun readValue(): Any? {
            lastWasNullLiteral = false
            skipWhitespace()
            if (atEnd()) return null
            return when (text[pos]) {
                '{' -> readObject()
                '[' -> readArray()
                '"' -> readString()
                't' -> readLiteral("true", true)
                'f' -> readLiteral("false", false)
                'n' -> readLiteral("null", null)
                else -> readNumber()
            }
        }

        private fun readObject(): Map<String, Any?>? {
            pos++ // '{'
            val map = LinkedHashMap<String, Any?>()
            skipWhitespace()
            if (!atEnd() && text[pos] == '}') {
                pos++
                return map
            }
            while (true) {
                skipWhitespace()
                if (atEnd() || text[pos] != '"') return null
                val key = readString() ?: return null
                skipWhitespace()
                if (atEnd() || text[pos] != ':') return null
                pos++
                // A JSON null value is indistinguishable from failure here,
                // which is fine: fields we read treat both as absent.
                val value = readValue()
                if (value == null && !lastWasNullLiteral) return null
                map[key] = value
                skipWhitespace()
                if (atEnd()) return null
                when (text[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return map
                    }
                    else -> return null
                }
            }
        }

        private fun readArray(): List<Any?>? {
            pos++ // '['
            val list = mutableListOf<Any?>()
            skipWhitespace()
            if (!atEnd() && text[pos] == ']') {
                pos++
                return list
            }
            while (true) {
                val value = readValue()
                if (value == null && !lastWasNullLiteral) return null
                list.add(value)
                skipWhitespace()
                if (atEnd()) return null
                when (text[pos]) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return list
                    }
                    else -> return null
                }
            }
        }

        private var lastWasNullLiteral = false

        private fun readLiteral(word: String, value: Any?): Any? {
            lastWasNullLiteral = false
            if (!text.startsWith(word, pos)) return null
            pos += word.length
            lastWasNullLiteral = value == null
            return value
        }

        private fun readString(): String? {
            // Caller has checked text[pos] == '"'.
            pos++
            val out = StringBuilder()
            while (pos < text.length) {
                val c = text[pos++]
                when (c) {
                    '"' -> return out.toString()
                    '\\' -> {
                        if (pos >= text.length) return null
                        when (val esc = text[pos++]) {
                            '"' -> out.append('"')
                            '\\' -> out.append('\\')
                            '/' -> out.append('/')
                            'b' -> out.append('\b')
                            'f' -> out.append('\u000C')
                            'n' -> out.append('\n')
                            'r' -> out.append('\r')
                            't' -> out.append('\t')
                            'u' -> {
                                if (pos + 4 > text.length) return null
                                val hex = text.substring(pos, pos + 4)
                                val code = hex.toIntOrNull(16) ?: return null
                                out.append(code.toChar())
                                pos += 4
                            }
                            else -> return null
                        }
                    }
                    else -> out.append(c)
                }
            }
            return null // unterminated
        }

        private fun readNumber(): Double? {
            val start = pos
            if (!atEnd() && text[pos] == '-') pos++
            while (!atEnd() && text[pos] in "0123456789.eE+-") pos++
            if (pos == start) return null
            return text.substring(start, pos).toDoubleOrNull()
        }
    }
}
