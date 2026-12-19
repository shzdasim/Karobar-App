package com.citypharmacy.customer.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.compose.ui.platform.LocalLifecycleOwner
import com.citypharmacy.customer.data.AppUpdater
import com.citypharmacy.customer.model.AppUpdate
import com.citypharmacy.customer.model.AppUpdateInfo
import java.io.File
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * In-app updater UI state machine, desktop-style: a silent check on app
 * start pops "Update available" over whatever is on screen (auth
 * included) with Update now / Later; Update now downloads with a percent
 * bar, then Android's own installer asks the user to confirm. "Later" is
 * remembered per version so the same build does not nag every launch; a
 * newer build prompts again, and the Account screen's manual check always
 * reports its result.
 */
sealed interface UpdateUiState {
    data object Idle : UpdateUiState
    data object Checking : UpdateUiState // manual check only; silent shows nothing
    data class Available(val info: AppUpdateInfo) : UpdateUiState
    data class Downloading(val info: AppUpdateInfo, val percent: Int) : UpdateUiState
    data class NeedInstallPermission(val info: AppUpdateInfo, val file: File) : UpdateUiState
    data class UpToDate(val currentVersionName: String) : UpdateUiState
    data class Failed(val message: String, val retryInfo: AppUpdateInfo?) : UpdateUiState
}

class UpdateController(
    private val appContext: android.content.Context,
    private val scope: CoroutineScope,
) {
    var state by mutableStateOf<UpdateUiState>(UpdateUiState.Idle)
        private set

    val currentVersionName: String
    val currentVersionCode: Long

    private var downloadJob: Job? = null
    private var silentCheckDone = false

    init {
        val (name, code) = runCatching { AppUpdater.currentVersion(appContext) }
            .getOrDefault("" to 0L)
        currentVersionName = name
        currentVersionCode = code
    }

    val isChecking: Boolean get() = state is UpdateUiState.Checking

    /** Once per app start; failures and "already dismissed" stay silent. */
    fun silentCheck() {
        if (silentCheckDone) return
        silentCheckDone = true
        scope.launch {
            val info = runCatching { AppUpdater.checkForUpdate() }.getOrNull()
                ?: return@launch
            if (!AppUpdate.isUpdateAvailable(currentVersionCode, info)) return@launch
            if (info.versionCode <= AppUpdater.dismissedVersionCode(appContext)) {
                return@launch
            }
            // Do not stomp a manual flow the user already started.
            if (state is UpdateUiState.Idle) state = UpdateUiState.Available(info)
        }
    }

    /** Account-screen check: always reports up-to-date / update / error. */
    fun manualCheck() {
        if (state is UpdateUiState.Checking || state is UpdateUiState.Downloading) return
        state = UpdateUiState.Checking
        scope.launch {
            try {
                val info = AppUpdater.checkForUpdate()
                state = if (AppUpdate.isUpdateAvailable(currentVersionCode, info)) {
                    UpdateUiState.Available(info!!)
                } else {
                    UpdateUiState.UpToDate(currentVersionName)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // Show the real reason (rate limit vs server vs network);
                // never blame the customer's internet by default.
                state = UpdateUiState.Failed(
                    e.message ?: AppUpdate.checkErrorText(null),
                    retryInfo = null,
                )
            }
        }
    }

    fun updateNow(info: AppUpdateInfo) {
        if (downloadJob?.isActive == true) return
        state = UpdateUiState.Downloading(info, 0)
        downloadJob = scope.launch {
            try {
                val dest = AppUpdater.updateFile(appContext, info)
                val file = AppUpdater.downloadApk(info, dest) { percent ->
                    if (state is UpdateUiState.Downloading) {
                        state = UpdateUiState.Downloading(info, percent)
                    }
                }
                installOrAskPermission(info, file)
            } catch (e: CancellationException) {
                state = UpdateUiState.Idle
                throw e
            } catch (e: Exception) {
                state = UpdateUiState.Failed(
                    e.message ?: "The update could not be downloaded. Please try again.",
                    retryInfo = info,
                )
            }
        }
    }

    fun cancelDownload() {
        downloadJob?.cancel()
        downloadJob = null
        state = UpdateUiState.Idle
    }

    /** "Later": remember this version; prompt again only for a newer one. */
    fun later(info: AppUpdateInfo) {
        AppUpdater.rememberDismissed(appContext, info.versionCode)
        state = UpdateUiState.Idle
    }

    fun dismiss() {
        state = UpdateUiState.Idle
    }

    fun openInstallSettings() {
        runCatching { appContext.startActivity(AppUpdater.unknownSourcesIntent(appContext)) }
    }

    /** Back from Settings (or the dialog's retry): install if now allowed. */
    fun resumeInstallIfAllowed() {
        val pending = state as? UpdateUiState.NeedInstallPermission ?: return
        if (AppUpdater.canInstall(appContext)) {
            installOrAskPermission(pending.info, pending.file)
        }
    }

    private fun installOrAskPermission(info: AppUpdateInfo, file: File) {
        if (!file.exists()) {
            state = UpdateUiState.Failed(
                "The downloaded update file is missing. Please download it again.",
                retryInfo = info,
            )
            return
        }
        if (AppUpdater.canInstall(appContext)) {
            state = UpdateUiState.Idle
            runCatching { AppUpdater.installApk(appContext, file) }
                .onFailure {
                    state = UpdateUiState.Failed(
                        "Android could not open the installer. Please try again.",
                        retryInfo = info,
                    )
                }
        } else {
            state = UpdateUiState.NeedInstallPermission(info, file)
        }
    }
}

@Composable
fun rememberUpdateController(): UpdateController {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val controller = remember {
        UpdateController(context.applicationContext, scope)
    }
    // Returning from the unknown-sources Settings screen resumes install.
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner, controller) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) controller.resumeInstallIfAllowed()
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    return controller
}

/** All updater dialogs; render once at the app root, over every screen. */
@Composable
fun UpdateDialogs(controller: UpdateController) {
    when (val state = controller.state) {
        UpdateUiState.Idle -> Unit

        UpdateUiState.Checking -> AlertDialog(
            onDismissRequest = {},
            title = { Text("Checking for updates…") },
            text = { LinearProgressIndicator(Modifier.fillMaxWidth(), color = CityGreen) },
            confirmButton = {},
        )

        is UpdateUiState.Available -> AlertDialog(
            onDismissRequest = { controller.later(state.info) },
            title = { Text("Update available") },
            text = {
                Column {
                    Text(
                        "City Pharmacy ${state.info.versionName} is ready " +
                            "(you have ${controller.currentVersionName.ifBlank { "an older version" }}).",
                        fontWeight = FontWeight.Bold,
                    )
                    if (state.info.whatsNew.isNotBlank()) {
                        Spacer(Modifier.height(10.dp))
                        Text("What's new", style = MaterialTheme.typography.titleSmall)
                        Spacer(Modifier.height(4.dp))
                        Text(
                            state.info.whatsNew,
                            modifier = Modifier
                                .heightIn(max = 220.dp)
                                .verticalScroll(rememberScrollState()),
                            style = MaterialTheme.typography.bodyMedium,
                        )
                    }
                    Spacer(Modifier.height(10.dp))
                    Text(
                        "The update downloads inside the app, then Android " +
                            "will ask you to confirm the install.",
                        color = CityMuted,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = { controller.updateNow(state.info) },
                    colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
                ) { Text("Update now") }
            },
            dismissButton = {
                TextButton(onClick = { controller.later(state.info) }) { Text("Later") }
            },
        )

        is UpdateUiState.Downloading -> AlertDialog(
            onDismissRequest = {},
            title = { Text("Downloading update…") },
            text = {
                Column {
                    LinearProgressIndicator(
                        progress = { state.percent / 100f },
                        modifier = Modifier.fillMaxWidth(),
                        color = CityGreen,
                    )
                    Spacer(Modifier.height(8.dp))
                    Text(
                        "City Pharmacy ${state.info.versionName} · ${state.percent}%",
                        color = CityMuted,
                    )
                }
            },
            confirmButton = {},
            dismissButton = {
                TextButton(onClick = { controller.cancelDownload() }) { Text("Cancel") }
            },
        )

        is UpdateUiState.NeedInstallPermission -> AlertDialog(
            onDismissRequest = { controller.dismiss() },
            title = { Text("Allow installs from City Pharmacy") },
            text = {
                Text(
                    "The update is downloaded. Android needs your permission " +
                        "before this app can install it: on the next screen, " +
                        "turn on \"Allow from this source\", then come back — " +
                        "the install will continue, and Android will ask you " +
                        "to confirm."
                )
            },
            confirmButton = {
                Button(
                    onClick = { controller.openInstallSettings() },
                    colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
                ) { Text("Open settings") }
            },
            dismissButton = {
                TextButton(onClick = { controller.resumeInstallIfAllowed() }) {
                    Text("I allowed it — install")
                }
            },
        )

        is UpdateUiState.UpToDate -> AlertDialog(
            onDismissRequest = { controller.dismiss() },
            title = { Text("You're up to date") },
            text = {
                Text(
                    "City Pharmacy ${state.currentVersionName} is the latest version."
                )
            },
            confirmButton = {
                Button(
                    onClick = { controller.dismiss() },
                    colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
                ) { Text("OK") }
            },
        )

        is UpdateUiState.Failed -> AlertDialog(
            onDismissRequest = { controller.dismiss() },
            title = { Text("Update problem") },
            text = { Text(state.message) },
            confirmButton = {
                if (state.retryInfo != null) {
                    Button(
                        onClick = { controller.updateNow(state.retryInfo) },
                        colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
                    ) { Text("Try again") }
                } else {
                    Button(
                        onClick = { controller.manualCheck() },
                        colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
                    ) { Text("Try again") }
                }
            },
            dismissButton = {
                TextButton(onClick = { controller.dismiss() }) { Text("Close") }
            },
        )
    }
}
