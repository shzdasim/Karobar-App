plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
}

// google-services.json is NOT in source control (see README). Apply the
// google-services plugin only when Malik drops the real file into app/,
// so the source tree stays readable/buildable-configured without a fake key.
// Without the file the app builds but shows a "Firebase not configured"
// screen at runtime instead of crashing.
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}

android {
    // PACKAGE NAME DECISION NEEDED: this is a placeholder. It must match the
    // Android app registered in the Firebase project (google-services.json).
    // Changing it later after Play Store release is not possible.
    namespace = "com.citypharmacy.customer"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.citypharmacy.customer"
        minSdk = 26
        targetSdk = 35
        // CI passes -PversionCode=<run number> -PversionName=1.0.<run>
        // so every city-pharmacy Android build is a distinct upgrade.
        versionCode = (findProperty("versionCode") as String?)?.toIntOrNull() ?: 1
        versionName = (findProperty("versionName") as String?) ?: "0.1.0"
    }

    // Release signing is opt-in via environment (CI secrets). The keystore
    // file itself is never committed: CI decodes ANDROID_KEYSTORE_BASE64
    // to a temp file and points ANDROID_KEYSTORE_PATH at it. Without these
    // vars, assembleRelease produces an UNSIGNED apk (not installable) and
    // CI falls back to the debug-signed APK, which installs fine for
    // testing but must never be the Play Store / customer release.
    signingConfigs {
        create("release") {
            val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
            if (!keystorePath.isNullOrBlank()) {
                storeFile = file(keystorePath)
                storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("ANDROID_KEY_ALIAS")
                keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            if (!System.getenv("ANDROID_KEYSTORE_PATH").isNullOrBlank()) {
                signingConfig = signingConfigs.getByName("release")
            }
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }
    buildFeatures {
        compose = true
    }
    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.extended)

    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.auth.ktx)
    implementation(libs.firebase.firestore.ktx)
    // No firebase-storage: prescription uploads use the Firestore
    // chunked relay (Storage needs a Blaze plan / provisioned bucket).

    implementation(libs.coil.compose)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.coroutines.play.services)
    testImplementation(libs.junit)
}
