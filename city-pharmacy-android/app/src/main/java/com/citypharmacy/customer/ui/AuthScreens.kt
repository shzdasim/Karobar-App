package com.citypharmacy.customer.ui

import android.app.Activity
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

/**
 * Register / login / OTP / reset-password screens. Malik's rule:
 * register first, then login — mobile number + password, email
 * optional, OTP sent to the mobile to verify it.
 */
@Composable
fun AuthGate(state: UiState, viewModel: AppViewModel) {
    val activity = LocalContext.current as? Activity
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
            AuthStep.REGISTER -> RegisterForm(state, viewModel, activity)
            AuthStep.LOGIN -> LoginForm(state, viewModel)
            AuthStep.OTP -> OtpForm(state, viewModel, activity)
            AuthStep.RESET_OTP -> ResetForm(state, viewModel, activity)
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
private fun RegisterForm(state: UiState, viewModel: AppViewModel, activity: Activity?) {
    var name by remember { mutableStateOf("") }
    var phone by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf("") }

    Text("Create your account", fontSize = 20.sp, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(6.dp))
    Text("We will send an OTP code to your mobile number to verify it.",
        fontSize = 13.sp, color = Color.Gray)
    Spacer(Modifier.height(18.dp))

    OutlinedTextField(name, { name = it }, label = { Text("Your name *") },
        modifier = Modifier.fillMaxWidth(), singleLine = true)
    Spacer(Modifier.height(12.dp))
    OutlinedTextField(
        phone, { phone = it }, label = { Text("Mobile number *") },
        placeholder = { Text("0300 1234567") },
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
        onClick = {
            if (activity != null) {
                viewModel.register(activity, name, phone, email, password, confirm)
            }
        },
        enabled = !state.authBusy && activity != null,
        modifier = Modifier.fillMaxWidth().height(54.dp),
        colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
        shape = RoundedCornerShape(14.dp),
    ) {
        if (state.authBusy) {
            CircularProgressIndicator(Modifier.size(22.dp), color = Color.White)
            Spacer(Modifier.width(10.dp))
        }
        Text("Register & send OTP", fontSize = 16.sp)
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
private fun OtpForm(state: UiState, viewModel: AppViewModel, activity: Activity?) {
    var code by remember { mutableStateOf("") }
    var cooldown by remember { mutableIntStateOf(60) }
    LaunchedEffect(state.otpSentAt) {
        cooldown = 60
        while (cooldown > 0) {
            delay(1000)
            cooldown -= 1
        }
    }

    Text("Enter OTP code", fontSize = 20.sp, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(6.dp))
    Text(
        "We sent a 6-digit code by SMS to ${state.pendingPhone}. " +
            "It may take a minute to arrive.",
        fontSize = 13.sp, color = Color.Gray,
    )
    Spacer(Modifier.height(18.dp))
    OutlinedTextField(
        code, { if (it.length <= 6) code = it.filter { c -> c.isDigit() } },
        label = { Text("OTP code *") },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
    )
    Spacer(Modifier.height(20.dp))
    Button(
        onClick = { viewModel.verifyOtp(code) },
        enabled = !state.authBusy && code.length == 6,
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
    OutlinedButton(
        onClick = { if (activity != null) viewModel.resendOtp(activity) },
        enabled = !state.authBusy && cooldown == 0 && activity != null,
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(if (cooldown > 0) "Resend OTP in ${cooldown}s" else "Resend OTP")
    }
    TextButton(onClick = { viewModel.cancelOtp() }) { Text("Use a different number") }
}

@Composable
private fun ResetForm(state: UiState, viewModel: AppViewModel, activity: Activity?) {
    var phone by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    var newPassword by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf("") }
    val otpSent = state.pendingPhone.isNotBlank()

    Text("Reset password", fontSize = 20.sp, fontWeight = FontWeight.Bold)
    Spacer(Modifier.height(6.dp))
    Text("We will send an OTP to your registered mobile number.",
        fontSize = 13.sp, color = Color.Gray)
    Spacer(Modifier.height(18.dp))
    OutlinedTextField(
        phone, { phone = it }, label = { Text("Mobile number *") },
        placeholder = { Text("0300 1234567") },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        enabled = !otpSent,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Phone),
    )
    if (!otpSent) {
        Spacer(Modifier.height(20.dp))
        Button(
            onClick = { if (activity != null) viewModel.sendResetOtp(activity, phone) },
            enabled = !state.authBusy && activity != null,
            modifier = Modifier.fillMaxWidth().height(54.dp),
            colors = ButtonDefaults.buttonColors(containerColor = CityGreen),
            shape = RoundedCornerShape(14.dp),
        ) { Text("Send OTP", fontSize = 16.sp) }
    } else {
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(
            code, { if (it.length <= 6) code = it.filter { c -> c.isDigit() } },
            label = { Text("OTP code *") },
            modifier = Modifier.fillMaxWidth(), singleLine = true,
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
            enabled = !state.authBusy && code.length == 6,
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
    }
    Spacer(Modifier.height(10.dp))
    TextButton(onClick = { viewModel.showLogin() }) { Text("Back to log in") }
}
