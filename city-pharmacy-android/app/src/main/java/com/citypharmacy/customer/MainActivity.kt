package com.citypharmacy.customer

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.lifecycle.viewmodel.compose.viewModel
import com.citypharmacy.customer.ui.AppViewModel
import com.citypharmacy.customer.ui.CityPharmacyApp
import com.citypharmacy.customer.ui.CityPharmacyTheme
import com.google.firebase.FirebaseApp

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        // Firebase config comes from app/google-services.json via the
        // google-services Gradle plugin. If the file was not present at
        // build time, initializeApp() returns null — show the setup
        // screen instead of crashing. No fake key is bundled.
        val firebaseConfigured = runCatching {
            FirebaseApp.initializeApp(this) != null ||
                FirebaseApp.getApps(this).isNotEmpty()
        }.getOrDefault(false)

        setContent {
            CityPharmacyTheme {
                val viewModel: AppViewModel = viewModel()
                if (firebaseConfigured) viewModel.start()
                CityPharmacyApp(viewModel, firebaseConfigured)
            }
        }
    }
}
