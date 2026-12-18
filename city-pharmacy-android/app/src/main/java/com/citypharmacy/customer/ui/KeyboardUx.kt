package com.citypharmacy.customer.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusDirection
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.input.ImeAction
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Malik's keyboard rule: the field being typed in must never hide
 * behind the keyboard, and Enter/Next on the keyboard moves to the
 * next field (Done/submit on the last one).
 *
 * keepVisibleOnFocus scrolls the focused field into the visible
 * column above the IME. The short delay lets the keyboard finish
 * opening first (imePadding on the scroll containers shrinks the
 * viewport, then bringIntoView lands the field above the keyboard);
 * a second request covers slow keyboard animations.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Modifier.keepVisibleOnFocus(): Modifier {
    val requester = remember { BringIntoViewRequester() }
    val scope = rememberCoroutineScope()
    return this
        .bringIntoViewRequester(requester)
        .onFocusChanged { state ->
            if (state.isFocused) {
                scope.launch {
                    delay(120)
                    requester.bringIntoView()
                    delay(300)
                    requester.bringIntoView()
                }
            }
        }
}

/** Next-field keyboard action: Enter/Next moves focus down the form. */
@Composable
fun nextFieldActions(): KeyboardActions {
    val focusManager = LocalFocusManager.current
    return KeyboardActions(
        onNext = { focusManager.moveFocus(FocusDirection.Down) },
    )
}

/**
 * Last-field keyboard action: Done dismisses the keyboard and, when
 * [onSubmit] is given, submits the form (register/login/OTP/reset/
 * checkout) exactly like tapping the main button.
 */
@Composable
fun doneFieldActions(onSubmit: (() -> Unit)? = null): KeyboardActions {
    val focusManager = LocalFocusManager.current
    return KeyboardActions(
        onDone = {
            focusManager.clearFocus()
            onSubmit?.invoke()
        },
    )
}

/** Search field: keyboard Search key dismisses (search is live). */
@Composable
fun searchFieldActions(onSearch: () -> Unit = {}): KeyboardActions {
    val focusManager = LocalFocusManager.current
    return KeyboardActions(
        onSearch = {
            onSearch()
            focusManager.clearFocus()
        },
    )
}

/** Pure rule, unit-tested: non-last fields Next, last field Done. */
fun imeActionFor(isLastField: Boolean): ImeAction =
    if (isLastField) ImeAction.Done else ImeAction.Next
