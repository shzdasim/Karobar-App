package com.citypharmacy.customer.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.Surface
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Chat
import androidx.compose.material.icons.filled.Medication
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.citypharmacy.customer.model.OtpStatus
import com.citypharmacy.customer.model.WhatsAppOtp
import kotlinx.coroutines.delay

/**
 * Register / login / OTP / reset-password screens. Malik's rule:
 * register first, then login — mobile number + password, email
 * optional, and a 6-digit code sent on WhatsApp by the shop PC to
 * verify the mobile (no SMS / Firebase Phone Auth).
 */
@Composable
fun AuthGate(state: UiState, viewModel: AppViewModel) {
    // DVAGO-pattern login restyle (Phase 1), auth flows unchanged:
    // back + title, illustration area, Name/Phone/Email fields,
    // uppercase SEND CODE. Guests can leave and keep browsing —
    // login is required only to order / upload a prescription.
    Box(Modifier.fillMaxSize().background(Color.White), contentAlignment = Alignment.TopCenter) {
        Column(
            Modifier.widthIn(max = CityDimens.formMaxWidth).fillMaxSize().imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = CityDimens.screenPadding, vertical = 10.dp),
            verticalArrangement = Arrangement.Top,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { viewModel.browseAsGuest() }) {
                    Icon(
                        Icons.AutoMirrored.Filled.ArrowBack,
                        contentDescription = "Back to browsing",
                        tint = CityGreen,
                    )
                }
                Text(
                    when (state.authStep) {
                        AuthStep.REGISTER -> "Register"
                        AuthStep.LOGIN -> "Login"
                        AuthStep.OTP -> "Verify mobile"
                        AuthStep.RESET_OTP -> "Reset password"
                        AuthStep.DONE -> "Login"
                    },
                    style = MaterialTheme.typography.titleLarge,
                    color = CityHeading,
                    fontWeight = FontWeight.ExtraBold,
                )
            }
            AuthIllustration()
            Text(
                when (state.authReturn) {
                    Screen.CHECKOUT ->
                        "Login to place your order — your cart is saved."
                    Screen.ACCOUNT ->
                        "Login to see your account and orders."
                    else ->
                        "Welcome to City Pharmacy — genuine medicines, pharmacist-checked."
                },
                color = CityInactive,
                style = MaterialTheme.typography.bodyMedium,
            )
            Spacer(Modifier.height(16.dp))
            Card(
                colors = CardDefaults.cardColors(containerColor = Color.White),
                elevation = CardDefaults.cardElevation(defaultElevation = 0.dp),
                border = BorderStroke(1.dp, CityBorder),
                shape = RoundedCornerShape(16.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(20.dp)) {
                    when (state.authStep) {
                        AuthStep.REGISTER -> RegisterForm(state, viewModel)
                        AuthStep.LOGIN -> LoginForm(state, viewModel)
                        AuthStep.OTP -> OtpForm(state, viewModel)
                        AuthStep.RESET_OTP -> ResetForm(state, viewModel)
                        AuthStep.DONE -> Centered { CircularProgressIndicator(color = CityGreen) }
                    }
                    state.authError?.let {
                        Spacer(Modifier.height(14.dp))
                        Surface(color = CityErrorSoft, shape = RoundedCornerShape(14.dp)) {
                            Text(
                                it,
                                color = CityErrorText,
                                modifier = Modifier.padding(12.dp),
                                style = MaterialTheme.typography.bodyMedium,
                            )
                        }
                    }
                    state.authNotice?.let {
                        Spacer(Modifier.height(14.dp))
                        Surface(color = CityGreenSoft, shape = RoundedCornerShape(14.dp)) {
                            Text(
                                it,
                                color = CityGreenDark,
                                fontWeight = FontWeight.Bold,
                                modifier = Modifier.padding(12.dp),
                                style = MaterialTheme.typography.bodyMedium,
                            )
                        }
                    }
                }
            }
            if (state.authStep != AuthStep.DONE) {
                Spacer(Modifier.height(16.dp))
                SecondaryButton(
                    "Browse as guest",
                    onClick = { viewModel.browseAsGuest() },
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    "No account needed to browse, search, or fill your cart. " +
                        "Login is only needed to place an order.",
                    color = CityInactive,
                    fontSize = 13.sp,
                )
            }
            // Scroll room so the last field can always rise above the keyboard.
            Spacer(Modifier.height(64.dp))
        }
    }
}

/** Own illustration treatment: phone + icons on a green ellipse. */
@Composable
private fun AuthIllustration() {
    Box(
        Modifier.fillMaxWidth().height(190.dp),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(Modifier.fillMaxSize()) {
            drawOval(
                color = CityGreenSoft,
                topLeft = Offset(size.width * 0.18f, size.height * 0.55f),
                size = Size(size.width * 0.64f, size.height * 0.40f),
            )
            drawOval(
                color = CityGoldSoft,
                topLeft = Offset(size.width * 0.66f, size.height * 0.04f),
                size = Size(size.width * 0.20f, size.height * 0.34f),
            )
        }
        Surface(
            color = Color.White,
            shape = RoundedCornerShape(24.dp),
            shadowElevation = 6.dp,
            border = BorderStroke(2.dp, CityBorder),
            modifier = Modifier.width(118.dp).height(164.dp),
        ) {
            Column(
                Modifier.fillMaxSize().padding(14.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                CityPharmacyLogo(Modifier.fillMaxWidth())
                Spacer(Modifier.height(12.dp))
                Surface(color = CityGreen, shape = RoundedCornerShape(16.dp)) {
                    Icon(
                        Icons.Filled.Chat,
                        contentDescription = null,
                        tint = Color.White,
                        modifier = Modifier.padding(12.dp).size(30.dp),
                    )
                }
                Spacer(Modifier.height(10.dp))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        Icons.Filled.VerifiedUser,
                        null,
                        tint = CityGold,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        "WhatsApp code",
                        color = CityGold,
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
        }
        Surface(
            color = CityGold,
            shape = RoundedCornerShape(50),
            shadowElevation = 5.dp,
            modifier = Modifier.align(Alignment.TopEnd)
                .padding(end = 34.dp, top = 18.dp),
        ) {
            Icon(
                Icons.Filled.Medication,
                contentDescription = null,
                tint = Color.White,
                modifier = Modifier.padding(11.dp).size(24.dp),
            )
        }
        Surface(
            color = CityGreenSoft,
            shape = RoundedCornerShape(50),
            modifier = Modifier.align(Alignment.BottomStart)
                .padding(start = 30.dp, bottom = 22.dp),
        ) {
            Icon(
                Icons.Filled.PhoneAndroid,
                contentDescription = null,
                tint = CityGreen,
                modifier = Modifier.padding(9.dp).size(20.dp),
            )
        }
    }
}

@Composable
private fun RegisterForm(state: UiState, viewModel: AppViewModel) {
    // Non-secret fields are rememberSaveable (explicit keys, so the
    // register/login/reset forms never restore into each other) and
    // survive rotation/process death. Passwords and OTP codes are
    // deliberately plain remember: never written to saved state.
    var name by rememberSaveable(key = "register_name") { mutableStateOf("") }
    var phone by rememberSaveable(key = "register_phone") { mutableStateOf("") }
    var email by rememberSaveable(key = "register_email") { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf("") }

    Text("Create your account", style = MaterialTheme.typography.titleLarge, color = CityHeading)
    Spacer(Modifier.height(6.dp))
    Text("Set a password, then we send a 6-digit code on WhatsApp to verify your mobile number.",
        fontSize = 13.sp, color = CityMuted)
    Spacer(Modifier.height(18.dp))

    OutlinedTextField(name, { name = it }, label = { Text("Your Name *") },
        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
        keyboardActions = nextFieldActions())
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        phone, { phone = it }, label = { Text("Phone Number *") },
        placeholder = { Text("0300 1234567") },
        supportingText = { Text("Use a number that is on WhatsApp") },
        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next, keyboardType = KeyboardType.Phone),
        keyboardActions = nextFieldActions(),
    )
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        email, { email = it }, label = { Text("Email Address (optional)") },
        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next, keyboardType = KeyboardType.Email),
        keyboardActions = nextFieldActions(),
    )
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        password, { password = it }, label = { Text("Password *") },
        supportingText = { Text("At least 8 characters, with a letter and a number") },
        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next, keyboardType = KeyboardType.Password),
        keyboardActions = nextFieldActions(),
    )
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        confirm, { confirm = it }, label = { Text("Confirm password *") },
        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done, keyboardType = KeyboardType.Password),
        keyboardActions = doneFieldActions { viewModel.register(name, phone, email, password, confirm) },
    )
    Spacer(Modifier.height(20.dp))
    Button(
        onClick = { viewModel.register(name, phone, email, password, confirm) },
        enabled = !state.authBusy,
        modifier = Modifier.fillMaxWidth().height(CityDimens.buttonHeight),
        colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
        shape = RoundedCornerShape(16.dp),
    ) {
        if (state.authBusy) {
            CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
            Spacer(Modifier.width(10.dp))
        }
        Text("SEND CODE", fontWeight = FontWeight.Bold)
    }
    Spacer(Modifier.height(10.dp))
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text("Already registered?", color = CityMuted)
        TextButton(onClick = { viewModel.showLogin() }) { Text("LOG IN", fontWeight = FontWeight.Bold) }
    }
}

@Composable
private fun LoginForm(state: UiState, viewModel: AppViewModel) {
    var phone by rememberSaveable(key = "login_phone") { mutableStateOf("") }
    var password by remember { mutableStateOf("") }

    Text("Welcome back", style = MaterialTheme.typography.titleLarge, color = CityHeading)
    Spacer(Modifier.height(18.dp))
    OutlinedTextField(
        phone, { phone = it }, label = { Text("Phone Number *") },
        placeholder = { Text("0300 1234567") },
        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next, keyboardType = KeyboardType.Phone),
        keyboardActions = nextFieldActions(),
    )
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        password, { password = it }, label = { Text("Password *") },
        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done, keyboardType = KeyboardType.Password),
        keyboardActions = doneFieldActions { viewModel.login(phone, password) },
    )
    Spacer(Modifier.height(20.dp))
    Button(
        onClick = { viewModel.login(phone, password) },
        enabled = !state.authBusy,
        modifier = Modifier.fillMaxWidth().height(CityDimens.buttonHeight),
        colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
        shape = RoundedCornerShape(16.dp),
    ) {
        if (state.authBusy) {
            CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
            Spacer(Modifier.width(10.dp))
        }
        Text("LOG IN", fontWeight = FontWeight.Bold)
    }
    Spacer(Modifier.height(6.dp))
    TextButton(onClick = { viewModel.showReset() }) { Text("Forgot password?") }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text("New to City Pharmacy?", color = CityMuted)
        TextButton(onClick = { viewModel.showRegister() }) { Text("Register") }
    }
}

@Composable
private fun OtpForm(state: UiState, viewModel: AppViewModel) {
    var code by remember { mutableStateOf("") }
    val nowMs = rememberNowMs(state.otpRequestedAt > 0L)
    val cooldown = WhatsAppOtp.resendCooldownSeconds(state.otpRequestedAt, nowMs)
    val otpHint = otpFieldHint(state)

    Text("Enter WhatsApp code", style = MaterialTheme.typography.titleLarge)
    Spacer(Modifier.height(6.dp))
    OtpStatusText(state, nowMs)
    Spacer(Modifier.height(18.dp))
    OutlinedTextField(
        code, { if (it.length <= 6) code = it.filter { c -> c.isDigit() } },
        label = { Text("6-digit code *") },
        supportingText = if (otpHint == null) null else ({ Text(otpHint) }),
        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
        // Always tappable (see WhatsAppOtp.isCodeEntryEnabled): in
        // 1.0.26 this was gated on the shop having sent the code,
        // so while no OTP had arrived the field looked dead.
        enabled = WhatsAppOtp.isCodeEntryEnabled(state.otpStatus, state.authBusy),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done, keyboardType = KeyboardType.NumberPassword),
        keyboardActions = doneFieldActions { if (code.length == 6) viewModel.verifyOtp(code) },
    )
    Spacer(Modifier.height(20.dp))
    Button(
        onClick = { viewModel.verifyOtp(code) },
        // Not gated on the shop having sent: tapping with a full
        // code while still waiting explains itself via the
        // ViewModel instead of being another dead control.
        enabled = !state.authBusy && code.length == 6,
        modifier = Modifier.fillMaxWidth().height(CityDimens.buttonHeight),
        colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
        shape = RoundedCornerShape(16.dp),
    ) {
        if (state.authBusy) {
            CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
            Spacer(Modifier.width(10.dp))
        }
        Text("VERIFY & CONTINUE", fontWeight = FontWeight.Bold)
    }
    Spacer(Modifier.height(10.dp))
    ResendCodeButton(state, cooldown) { viewModel.resendOtp() }
    TextButton(onClick = { viewModel.cancelOtp() }) { Text("Use a different number") }
}

@Composable
private fun ResetForm(state: UiState, viewModel: AppViewModel) {
    var phone by rememberSaveable(key = "reset_phone") { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf("") }
    val codeRequested = state.pendingPhone.isNotBlank()
    val nowMs = rememberNowMs(state.otpRequestedAt > 0L)
    val cooldown = WhatsAppOtp.resendCooldownSeconds(state.otpRequestedAt, nowMs)
    val codeVerified = state.otpStatus == OtpStatus.VERIFIED
    val otpHint = otpFieldHint(state)

    Text("Reset password", style = MaterialTheme.typography.titleLarge)
    Spacer(Modifier.height(6.dp))
    if (!codeRequested) {
        Text(
            "We will send a 6-digit code on WhatsApp to your registered " +
                "mobile number.",
            fontSize = 13.sp, color = CityMuted,
        )
    } else {
        OtpStatusText(state, nowMs)
    }
    Spacer(Modifier.height(18.dp))
    OutlinedTextField(
        phone, { phone = it }, label = { Text("Phone Number *") },
        placeholder = { Text("0300 1234567") },
        supportingText = { Text("Use a number that is on WhatsApp") },
        modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
        enabled = !codeRequested,
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done, keyboardType = KeyboardType.Phone),
        keyboardActions = doneFieldActions { if (!codeRequested) viewModel.sendResetOtp(phone) },
    )
    if (!codeRequested) {
        Spacer(Modifier.height(20.dp))
        Button(
            onClick = { viewModel.sendResetOtp(phone) },
            enabled = !state.authBusy,
            modifier = Modifier.fillMaxWidth().height(CityDimens.buttonHeight),
            colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
            shape = RoundedCornerShape(16.dp),
        ) {
            if (state.authBusy) {
                CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
                Spacer(Modifier.width(10.dp))
            }
            Text("SEND CODE", fontWeight = FontWeight.Bold)
        }
    } else {
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            code, { if (it.length <= 6) code = it.filter { c -> c.isDigit() } },
            label = { Text("6-digit code *") },
            supportingText = if (otpHint == null) null else ({ Text(otpHint) }),
            modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
            // Always tappable, same 1.0.26 dead-field fix as OtpForm.
            enabled = WhatsAppOtp.isCodeEntryEnabled(state.otpStatus, state.authBusy),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next, keyboardType = KeyboardType.NumberPassword),
            keyboardActions = nextFieldActions(),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            newPassword, { newPassword = it }, label = { Text("New password *") },
            supportingText = { Text("At least 8 characters, with a letter and a number") },
            modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next, keyboardType = KeyboardType.Password),
            keyboardActions = nextFieldActions(),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            confirm, { confirm = it }, label = { Text("Confirm new password *") },
            modifier = Modifier.fillMaxWidth().keepVisibleOnFocus(), singleLine = true, shape = RoundedCornerShape(CityDimens.fieldRadius),
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done, keyboardType = KeyboardType.Password),
            keyboardActions = doneFieldActions { viewModel.resetPassword(code, newPassword, confirm) },
        )
        Spacer(Modifier.height(20.dp))
        Button(
            onClick = { viewModel.resetPassword(code, newPassword, confirm) },
            enabled = !state.authBusy && (codeVerified || code.length == 6),
            modifier = Modifier.fillMaxWidth().height(CityDimens.buttonHeight),
            colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
            shape = RoundedCornerShape(16.dp),
        ) {
            if (state.authBusy) {
                CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
                Spacer(Modifier.width(10.dp))
            }
            Text("SET NEW PASSWORD", fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(10.dp))
        ResendCodeButton(state, cooldown) { viewModel.resendOtp() }
        TextButton(onClick = { viewModel.showReset() }) {
            Text("Use a different number")
        }
    }
    Spacer(Modifier.height(10.dp))
    TextButton(onClick = { viewModel.showLogin() }) { Text("Back to log in") }
}

/**
 * Hint under the code field while no checkable code exists yet, so
 * the (now always tappable) field explains what to do next instead
 * of silently doing nothing. Null once the shop has sent a code.
 */
private fun otpFieldHint(state: UiState): String? = when {
    WhatsAppOtp.canSubmitCode(state.otpStatus) -> null
    state.otpStatus == null ->
        "Tap \"Send code on WhatsApp\" below, then enter the code here."
    state.otpStatus == OtpStatus.PENDING ->
        "Waiting for the code on WhatsApp — you can type it here as soon as it arrives."
    state.otpStatus == OtpStatus.FAILED ||
        state.otpStatus == OtpStatus.EXPIRED ||
        state.otpStatus == OtpStatus.LOCKED ->
        "Request a new code below, then enter it here."
    else -> null
}

/**
 * Status line for the WhatsApp code: sent copy, the waiting-for-shop
 * state when a request stays pending >20s (shop computer may be
 * offline), and attempts left after a wrong code. The shop's
 * customer_message itself (e.g. its offline failure text) is shown
 * via authError/authNotice under the form.
 */
@Composable
private fun OtpStatusText(state: UiState, nowMs: Long) {
    val phone = state.pendingPhone
    val waiting = WhatsAppOtp.isWaitingForShop(
        state.otpStatus, state.otpRequestedAt, nowMs
    )
    val text = when {
        waiting ->
            "Waiting for City Pharmacy… the shop computer may be offline. " +
                "Your code will arrive on WhatsApp to $phone once it is back."
        state.otpStatus == OtpStatus.PENDING ->
            "Sending a 6-digit code on WhatsApp to $phone…"
        state.otpStatus == OtpStatus.SENT || state.otpStatus == OtpStatus.WRONG ||
            state.otpStatus == OtpStatus.VERIFIED ->
            "We sent a 6-digit code on WhatsApp to $phone. " +
                "It may take a minute to arrive."
        state.otpStatus == OtpStatus.FAILED ||
            state.otpStatus == OtpStatus.EXPIRED ||
            state.otpStatus == OtpStatus.LOCKED ->
            "Request a new code on WhatsApp to $phone."
        else ->
            "We will send a 6-digit code on WhatsApp to $phone to verify it."
    }
    Text(text, fontSize = 13.sp, color = CityMuted)
    state.otpAttemptsLeft?.let { left ->
        if (state.otpStatus == OtpStatus.SENT || state.otpStatus == OtpStatus.WRONG) {
            Spacer(Modifier.height(4.dp))
            Text(
                if (left == 1) "1 attempt left." else "$left attempts left.",
                fontSize = 13.sp, color = CityMuted,
            )
        }
    }
}

@Composable
private fun ResendCodeButton(state: UiState, cooldownSeconds: Int, onClick: () -> Unit) {
    OutlinedButton(
        onClick = onClick,
        enabled = !state.authBusy && cooldownSeconds == 0 &&
            state.otpStatus != OtpStatus.VERIFIED,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            when {
                cooldownSeconds > 0 -> "Resend code in ${cooldownSeconds}s"
                state.otpStatus == null -> "Send code on WhatsApp"
                else -> "Resend code on WhatsApp"
            }
        )
    }
}

/** Ticking clock (1s) while an OTP request is live, for cooldown/waiting. */
@Composable
private fun rememberNowMs(active: Boolean): Long {
    var nowMs by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(active) {
        nowMs = System.currentTimeMillis()
        while (active) {
            delay(1000)
            nowMs = System.currentTimeMillis()
        }
    }
    return nowMs
}
