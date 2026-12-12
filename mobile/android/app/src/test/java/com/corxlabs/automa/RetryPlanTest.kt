package com.corxlabs.automa

import org.junit.Assert.assertEquals
import org.junit.Test

/** Try now while Automa starts reloaded the page (and lost what was typed): the sheet was read after it was removed. */
class RetryPlanTest {
    @Test
    fun whileAutomaStartsTheSheetStaysAndThePageIsNotLoadedAgain() {
        assertEquals(RetryPlan.ASK_KEEP_SHEET, RetryPlan.decide(wasStarting = true, onServerPage = true, mainFrameFailures = 2))
        assertEquals(RetryPlan.ASK_KEEP_SHEET, RetryPlan.decide(wasStarting = true, onServerPage = true, mainFrameFailures = 0))
    }

    @Test
    fun aFinePageIsOnlyCheckedAndAFailedOneIsLoadedAgain() {
        assertEquals(RetryPlan.ASK, RetryPlan.decide(wasStarting = false, onServerPage = true, mainFrameFailures = 0))
        assertEquals(RetryPlan.RELOAD, RetryPlan.decide(wasStarting = false, onServerPage = true, mainFrameFailures = 1))
        assertEquals(RetryPlan.OPEN, RetryPlan.decide(wasStarting = false, onServerPage = false, mainFrameFailures = 0))
        assertEquals(RetryPlan.OPEN, RetryPlan.decide(wasStarting = true, onServerPage = false, mainFrameFailures = 3))
    }
}
