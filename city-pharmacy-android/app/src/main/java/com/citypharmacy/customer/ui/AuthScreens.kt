package com.citypharmacy.customer.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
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
    Column(
        Modifier.fillMaxSize().background(CityBackground)
            .verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        // Approved flat green/gold wordmark on the cream auth background.
        CityPharmacyLogo(Modifier.fillMaxWidth(0.92f))
        Spacer(Modifier.height(8.dp))
        Text("Order medicines from your phone", fontSize = 13.sp, color = Color.Gray)
        Spacer(Modifier.height(28.dp))

        when (state.authStep) {
            AuthStep.REGISTER -> RegisterForm(state, viewModel)
            AuthStep.LOGIN -> LoginForm(state, viewModel)
            AuthStep.OTP -> OtpForm(state, viewModel)
            AuthStep.RESET_OTP -> ResetForm(state, viewModel)
            AuthStep.DONE -> Centered { CircularProgressIndicator(color = CityGreen) }
        }

        state.authError?.let {
            Spacer(Modifier.height(14.dp))
            Text(it, color = MaterialTheme.colorScheme.error)
        }
        state.authNotice?.let {
            Spacer(Modifier.height(14.dp))
            Text(it, color = CityGreen, fontWeight = FontWeight.Bold)
        }
    }
}

@Composable
private fun RegisterForm(state: UiState, viewModel: AppViewModel) {
    var name by remember { mutableStateOf("") }
    var phone by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf("") }

    Text("Create your account", fontSize = 20.sp, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(6.dp))
    Text("We will send a 6-digit code on WhatsApp to your mobile number to verify it.",
        fontSize = 13.sp, color = Color.Gray)
    Spacer(Modifier.height(18.dp))

    OutlinedTextField(name, { name = it }, label = { Text("Your name *") },
        modifier = Modifier.fillMaxWidth(), singleLine = true)
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        phone, { phone = it }, label = { Text("Mobile number *") },
        placeholder = { Text("0300 1234567") },
        supportingText = { Text("Use a number that is on WhatsApp") },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone),
    )
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        email, { email = it }, label = { Text("Email (optional)") },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
    )
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        password, { password = it }, label = { Text("Password *") },
        supportingText = { Text("At least 8 characters, with a letter and a number") },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
    )
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        confirm, { confirm = it }, label = { Text("Confirm password *") },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
    )
    Spacer(Modifier.height(20.dp))
    Button(
        onClick = { viewModel.register(name, phone, email, password, confirm) },
        enabled = !state.authBusy,
        modifier = Modifier.fillMaxWidth().height(54.dp),
        colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
        shape = RoundedCornerShape(14.dp),
    ) {
        if (state.authBusy) {
            CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
            Spacer(Modifier.width(10.dp))
        }
        Text("Register & send WhatsApp code", fontSize = 16.sp)
    }
    Spacer(Modifier.height(10.dp))
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text("Already registered?", color = Color.Gray)
        TextButton(onClick = { viewModel.showLogin() }) { Text("Log in") }
    }
}

@Composable
private fun LoginForm(state: UiState, viewModel: AppViewModel) {
    var phone by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }

    Text("Welcome back", fontSize = 20.sp, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(18.dp))
    OutlinedTextField(
        phone, { phone = it }, label = { Text("Mobile number *") },
        placeholder = { Text("0300 1234567") },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone),
    )
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        password, { password = it }, label = { Text("Password *") },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
    )
    Spacer(Modifier.height(20.dp))
    Button(
        onClick = { viewModel.login(phone, password) },
        enabled = !state.authBusy,
        modifier = Modifier.fillMaxWidth().height(54.dp),
        colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
        shape = RoundedCornerShape(14.dp),
    ) {
        if (state.authBusy) {
            CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
            Spacer(Modifier.width(10.dp))
        }
        Text("Log in", fontSize = 16.sp)
    }
    Spacer(Modifier.height(6.dp))
    TextButton(onClick = { viewModel.showReset() }) { Text("Forgot password?") }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text("New to City Pharmacy?", color = Color.Gray)
        TextButton(onClick = { viewModel.showRegister() }) { Text("Register") }
    }
}

@Composable
private fun OtpForm(state: UiState, viewModel: AppViewModel) {
    var code by remember { mutableStateOf("") }
    val nowMs = rememberNowMs(state.otpRequestedAt > 0L)
    val cooldown = WhatsAppOtp.resendCooldownSeconds(state.otpRequestedAt, nowMs)
    val codeReady = state.otpStatus == OtpStatus.SENT ||
        state.otpStatus == OtpStatus.WRONG

    Text("Enter WhatsApp code", fontSize = 20.sp, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(6.dp))
    OtpStatusText(state, nowMs)
    Spacer(Modifier.height(18.dp))
    OutlinedTextField(
        code, { if (it.length <= 6) code = it.filter { c -> c.isDigit() } },
        label = { Text("6-digit code *") },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        enabled = codeReady && !state.authBusy,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
    )
    Spacer(Modifier.height(20.dp))
    Button(
        onClick = { viewModel.verifyOtp(code) },
        enabled = !state.authBusy && codeReady && code.length == 6,
        modifier = Modifier.fillMaxWidth().height(54.dp),
        colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
        shape = RoundedCornerShape(14.dp),
    ) {
        if (state.authBusy) {
            CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
            Spacer(Modifier.width(10.dp))
        }
        Text("Verify & continue", fontSize = 16.sp)
    }
    Spacer(Modifier.height(10.dp))
    ResendCodeButton(state, cooldown) { viewModel.resendOtp() }
    TextButton(onClick = { viewModel.cancelOtp() }) { Text("Use a different number") }
}

@Composable
private fun ResetForm(state: UiState, viewModel: AppViewModel) {
    var phone by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf("") }
    val codeRequested = state.pendingPhone.isNotBlank()
    val nowMs = rememberNowMs(state.otpRequestedAt > 0L)
    val cooldown = WhatsAppOtp.resendCooldownSeconds(state.otpRequestedAt, nowMs)
    val codeReady = state.otpStatus == OtpStatus.SENT ||
        state.otpStatus == OtpStatus.WRONG
    val codeVerified = state.otpStatus == OtpStatus.VERIFIED

    Text("Reset password", fontSize = 20.sp, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(6.dp))
    if (!codeRequested) {
        Text(
            "We will send a 6-digit code on WhatsApp to your registered " +
                "mobile number.",
            fontSize = 13.sp, color = Color.Gray,
        )
    } else {
        OtpStatusText(state, nowMs)
    }
    Spacer(Modifier.height(18.dp))
    OutlinedTextField(
        phone, { phone = it }, label = { Text("Mobile number *") },
        placeholder = { Text("0300 1234567") },
        supportingText = { Text("Use a number that is on WhatsApp") },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        enabled = !codeRequested,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone),
    )
    if (!codeRequested) {
        Spacer(Modifier.height(20.dp))
        Button(
            onClick = { viewModel.sendResetOtp(phone) },
            enabled = !state.authBusy,
            modifier = Modifier.fillMaxWidth().height(54.dp),
            colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
            shape = RoundedCornerShape(14.dp),
        ) {
            if (state.authBusy) {
                CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
                Spacer(Modifier.width(10.dp))
            }
            Text("Send code on WhatsApp", fontSize = 16.sp)
        }
    } else {
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            code, { if (it.length <= 6) code = it.filter { c -> c.isDigit() } },
            label = { Text("6-digit code *") },
            modifier = Modifier.fillMaxWidth(), singleLine = true,
            enabled = codeReady && !state.authBusy,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            newPassword, { newPassword = it }, label = { Text("New password *") },
            supportingText = { Text("At least 8 characters, with a letter and a number") },
            modifier = Modifier.fillMaxWidth(), singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        )
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            confirm, { confirm = it }, label = { Text("Confirm new password *") },
            modifier = Modifier.fillMaxWidth(), singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        )
        Spacer(Modifier.height(20.dp))
        Button(
            onClick = { viewModel.resetPassword(code, newPassword, confirm) },
            enabled = !state.authBusy && (codeVerified || (codeReady && code.length == 6)),
            modifier = Modifier.fillMaxWidth().height(54.dp),
            colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
            shape = RoundedCornerShape(14.dp),
        ) {
            if (state.authBusy) {
                CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
                Spacer(Modifier.width(10.dp))
            }
            Text("Set new password", fontSize = 16.sp)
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
    Text(text, fontSize = 13.sp, color = Color.Gray)
    state.otpAttemptsLeft?.let { left ->
        if (state.otpStatus == OtpStatus.SENT || state.otpStatus == OtpStatus.WRONG) {
            Spacer(Modifier.height(4.dp))
            Text(
                if (left == 1) "1 attempt left." else "$left attempts left.",
                fontSize = 13.sp, color = Color.Gray,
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
