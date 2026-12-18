package com.citypharmacy.customer.data

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.citypharmacy.customer.model.AppUpdate
import com.citypharmacy.customer.model.AppUpdateInfo
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlin.coroutines.coroutineContext

/**
 * Android side of the in-app updater: talk to the GitHub release API,
 * download the APK into cache/updates/, verify it, and hand it to the
 * Android package installer. Decision logic lives in
 * [com.citypharmacy.customer.model.AppUpdate] so it stays unit-testable.
 *
 * Nothing here installs silently: Android always shows its own installer
 * confirmation, and on Android 8+ the user must also allow this app to
 * install unknown apps once (see [canInstall] / [unknownSourcesIntent]).
 */
object AppUpdater {

    private const val PREFS = "city_pharmacy"
    private const val KEY_DISMISSED_VERSION_CODE = "update_dismissed_version_code"
    private const val UPDATES_DIR = "updates"

    /** (versionName, versionCode) of the installed app, from PackageManager. */
    fun currentVersion(context: Context): Pair<String, Long> {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode
        } else {
            @Suppress("DEPRECATION") info.versionCode.toLong()
        }
        return (info.versionName ?: "") to code
    }

    /**
     * Fetches the latest published release. Returns the parsed release
     * (whether or not it is newer than the installed build), or null when
     * the payload carries no usable APK/version. Throws [IOException] on
     * network/HTTP failure so a manual check can say so honestly; the
     * silent start-up check swallows it.
     */
    suspend fun checkForUpdate(): AppUpdateInfo? = withContext(Dispatchers.IO) {
        val connection = openGet(AppUpdate.RELEASE_API_URL)
        try {
            val status = connection.responseCode
            if (status !in 200..299) {
                throw IOException("Update check failed (HTTP $status).")
            }
            val body = connection.inputStream.bufferedReader().use { it.readText() }
            AppUpdate.parseRelease(body)
        } finally {
            connection.disconnect()
        }
    }

    /** Where a downloaded update APK lives: cache/updates/ (file_paths.xml). */
    fun updateFile(context: Context, info: AppUpdateInfo): File {
        val dir = File(context.cacheDir, UPDATES_DIR).apply { mkdirs() }
        return File(dir, "CityPharmacy-Android-${info.versionCode}.apk")
    }

    /**
     * Downloads [info]'s APK to [dest], reporting whole-percent progress
     * (0..100) via [onProgress] when the size is known. The SHA-256 is
     * computed while streaming and checked against the release digest when
     * GitHub provided one; on mismatch the file is deleted and an
     * [IOException] is thrown — a tampered/corrupt APK is never handed to
     * the installer. Cancellation also deletes the partial file.
     */
    suspend fun downloadApk(
        info: AppUpdateInfo,
        dest: File,
        onProgress: (Int) -> Unit,
    ): File = withContext(Dispatchers.IO) {
        dest.parentFile?.mkdirs()
        // Drop stale downloads of older versions so cache stays one APK.
        dest.parentFile?.listFiles()?.forEach { if (it != dest) it.delete() }

        val connection = openGet(info.apkUrl)
        try {
            val status = connection.responseCode
            if (status !in 200..299) {
                throw IOException("Download failed (HTTP $status).")
            }
            val total = connection.contentLengthLong.takeIf { it > 0L }
                ?: info.apkSizeBytes
            val digest = MessageDigest.getInstance("SHA-256")
            var downloaded = 0L
            var lastPercent = -1
            connection.inputStream.use { input ->
                dest.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        coroutineContext.ensureActive()
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        digest.update(buffer, 0, read)
                        downloaded += read
                        if (total != null && total > 0L) {
                            val percent = ((downloaded * 100L) / total)
                                .toInt().coerceIn(0, 100)
                            if (percent != lastPercent) {
                                lastPercent = percent
                                onProgress(percent)
                            }
                        }
                    }
                }
            }
            if (downloaded == 0L) {
                dest.delete()
                throw IOException("Download was empty. Please try again.")
            }
            val actualHex = digest.digest()
                .joinToString("") { "%02x".format(it) }
            if (!AppUpdate.digestMatches(info.apkDigest, actualHex)) {
                dest.delete()
                throw IOException(
                    "The downloaded update did not match its checksum, " +
                        "so it was discarded. Please try again."
                )
            }
            onProgress(100)
            dest
        } catch (e: CancellationException) {
            dest.delete()
            throw e
        } catch (e: IOException) {
            dest.delete()
            throw e
        } finally {
            connection.disconnect()
        }
    }

    /**
     * True when Android will let this app start an install. minSdk is 26,
     * so canRequestPackageInstalls() always exists; the SDK check keeps
     * lint honest.
     */
    fun canInstall(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
            context.packageManager.canRequestPackageInstalls()

    /** Settings screen where the user allows this app to install updates. */
    fun unknownSourcesIntent(context: Context): Intent =
        Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${context.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    /**
     * Opens the Android installer for a downloaded APK via the existing
     * FileProvider authority. The user still confirms in the installer;
     * because the update is signed with the same key it installs over the
     * current app keeping its data.
     */
    fun installApk(context: Context, file: File) {
        val uri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            file,
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }

    // ------------------------------------------------ dismissed-version nag

    /** versionCode the user last tapped "Later" on (0 = never). */
    fun dismissedVersionCode(context: Context): Long =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .getLong(KEY_DISMISSED_VERSION_CODE, 0L)

    fun rememberDismissed(context: Context, versionCode: Long) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putLong(KEY_DISMISSED_VERSION_CODE, versionCode)
            .apply()
    }

    private fun openGet(url: String): HttpURLConnection =
        (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 15_000
            readTimeout = 30_000
            // GitHub's API rejects requests without a User-Agent.
            setRequestProperty("User-Agent", "CityPharmacy-Android")
            setRequestProperty("Accept", "application/vnd.github+json")
            // https -> https redirects (release asset -> storage) are
            // followed automatically for GET.
            instanceFollowRedirects = true
        }
}
