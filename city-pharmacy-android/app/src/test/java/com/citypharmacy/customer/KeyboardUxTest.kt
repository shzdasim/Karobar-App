package com.citypharmacy.customer

import androidx.compose.ui.text.input.ImeAction
import com.citypharmacy.customer.ui.imeActionFor
import org.junit.Assert.assertEquals
import org.junit.Test

class KeyboardUxTest {
    @Test
    fun nonLastFieldShowsNext() {
        assertEquals(ImeAction.Next, imeActionFor(isLastField = false))
    }

    @Test
    fun lastFieldShowsDone() {
        assertEquals(ImeAction.Done, imeActionFor(isLastField = true))
    }
}
