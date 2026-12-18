package com.citypharmacy.customer

import com.citypharmacy.customer.model.AppUpdate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AppUpdateTest {

    // Shape of GET /repos/shzdasim/Karobar-App/releases/tags/
    // city-pharmacy-android-latest, trimmed to the fields we read plus
    // typical neighbours (nested objects, nulls, escaped body text).
    private val releaseJson = """
        {
          "tag_name": "city-pharmacy-android-latest",
          "name": "City Pharmacy Android 1.0.42",
          "draft": false,
          "prerelease": false,
          "body": "What's new:\n- Faster catalogue\n- \"Check for updates\" in Account",
          "assets": [
            {
              "name": "CityPharmacy-Android.apk.sha256",
              "size": 65,
              "digest": null,
              "browser_download_url": "https://github.com/shzdasim/Karobar-App/releases/download/city-pharmacy-android-latest/CityPharmacy-Android.apk.sha256"
            },
            {
              "name": "CityPharmacy-Android.apk",
              "size": 31457280,
              "digest": "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
              "browser_download_url": "https://github.com/shzdasim/Karobar-App/releases/download/city-pharmacy-android-latest/CityPharmacy-Android.apk",
              "uploader": {"login": "github-actions[bot]", "id": 41898282}
            }
          ]
        }
    """.trimIndent()

    @Test fun parsesRealReleaseShape() {
        val info = AppUpdate.parseRelease(releaseJson)!!
        assertEquals("1.0.42", info.versionName)
        assertEquals(42L, info.versionCode)
        assertEquals(
            "https://github.com/shzdasim/Karobar-App/releases/download/" +
                "city-pharmacy-android-latest/CityPharmacy-Android.apk",
            info.apkUrl,
        )
        assertEquals(31_457_280L, info.apkSizeBytes)
        assertEquals(
            "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            info.apkDigest,
        )
        assertEquals(
            "What's new:\n- Faster catalogue\n- \"Check for updates\" in Account",
            info.whatsNew,
        )
    }

    @Test fun updateOnlyWhenStrictlyNewer() {
        val info = AppUpdate.parseRelease(releaseJson)
        assertTrue(AppUpdate.isUpdateAvailable(41L, info))
        assertFalse(AppUpdate.isUpdateAvailable(42L, info))
        assertFalse(AppUpdate.isUpdateAvailable(43L, info))
        assertFalse(AppUpdate.isUpdateAvailable(1L, null))
    }

    @Test fun versionFromText() {
        assertEquals("1.0.42" to 42L, AppUpdate.versionFromText("City Pharmacy Android 1.0.42"))
        assertEquals("1.0.7" to 7L, AppUpdate.versionFromText("1.0.7"))
        assertNull(AppUpdate.versionFromText("city-pharmacy-android-latest"))
        assertNull(AppUpdate.versionFromText("City Pharmacy Android"))
        assertNull(AppUpdate.versionFromText("1.0.0"))
        assertNull(AppUpdate.versionFromText(""))
        assertNull(AppUpdate.versionFromText(null))
    }

    @Test fun versionFallsBackToAssetName() {
        val json = """
            {"name": "City Pharmacy Android", "body": null, "assets": [
              {"name": "CityPharmacy-Android-1.0.9.apk", "size": 10,
               "browser_download_url": "https://example.com/a.apk"}
            ]}
        """.trimIndent()
        val info = AppUpdate.parseRelease(json)!!
        assertEquals("1.0.9", info.versionName)
        assertEquals(9L, info.versionCode)
        assertEquals("", info.whatsNew)
        assertNull(info.apkDigest)
    }

    @Test fun malformedOrUnusablePayloadsMeanNoUpdate() {
        assertNull(AppUpdate.parseRelease(null))
        assertNull(AppUpdate.parseRelease(""))
        assertNull(AppUpdate.parseRelease("not json"))
        assertNull(AppUpdate.parseRelease("""{"name": "City Pharmacy Android 1.0.42"}"""))
        assertNull(AppUpdate.parseRelease("""{"name": "x 1.0.42", "assets": []}"""))
        // No version anywhere.
        assertNull(
            AppUpdate.parseRelease(
                """{"name": "City Pharmacy Android", "tag_name": "latest",
                    "assets": [{"name": "CityPharmacy-Android.apk",
                    "browser_download_url": "https://example.com/a.apk"}]}"""
            )
        )
        // Non-HTTPS download URL is never offered.
        assertNull(
            AppUpdate.parseRelease(
                """{"name": "City Pharmacy Android 1.0.42",
                    "assets": [{"name": "CityPharmacy-Android.apk",
                    "browser_download_url": "http://example.com/a.apk"}]}"""
            )
        )
        // Truncated JSON.
        assertNull(AppUpdate.parseRelease(releaseJson.dropLast(30)))
    }

    @Test fun whatsNewIsTrimmedAndCapped() {
        assertEquals("hello", AppUpdate.trimWhatsNew("  hello \n"))
        assertEquals("", AppUpdate.trimWhatsNew(null))
        val long = "x".repeat(5_000)
        val capped = AppUpdate.trimWhatsNew(long)
        assertTrue(capped.length <= 2_001)
        assertTrue(capped.endsWith("…"))
    }

    @Test fun digestVerification() {
        // sha256("") — the fixture digest above.
        val emptyHash = AppUpdate.sha256Hex(ByteArray(0))
        assertEquals(
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            emptyHash,
        )
        // sha256("abc"), computed independently.
        assertEquals(
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            AppUpdate.sha256Hex("abc".toByteArray()),
        )

        assertTrue(AppUpdate.digestMatches("sha256:$emptyHash", emptyHash))
        assertTrue(AppUpdate.digestMatches("sha256:${emptyHash.uppercase()}", emptyHash))
        assertFalse(
            AppUpdate.digestMatches(
                "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
                emptyHash,
            )
        )
        // Absent or foreign-format digest: nothing to verify against.
        assertTrue(AppUpdate.digestMatches(null, emptyHash))
        assertTrue(AppUpdate.digestMatches("", emptyHash))
        assertTrue(AppUpdate.digestMatches("md5:abc", emptyHash))
        assertTrue(AppUpdate.digestMatches("sha256:not-hex", emptyHash))
    }
}
