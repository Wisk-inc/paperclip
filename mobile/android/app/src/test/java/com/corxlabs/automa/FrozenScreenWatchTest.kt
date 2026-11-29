package com.corxlabs.automa

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * When the app leaves because its screen stopped answering, and when it must
 * not: a slow phone opening the board is not a frozen screen.
 */
class FrozenScreenWatchTest {
    private val onTime = 0L
    private val late = FrozenScreenWatch.LATE_LOOK_MS

    @Test
    fun anAppThatAnswersEveryLookIsNeverLeft() {
        val looks = FrozenScreenWatch.Looks()
        repeat(10_000) { assertFalse(looks.look(jobDone = true, lateMs = onTime, pageSilentMs = null)) }
    }

    @Test
    fun aHungAppIsLeftAfterAboutTwelveSeconds() {
        val looks = FrozenScreenWatch.Looks()
        assertTrue(looks.look(jobDone = true, lateMs = onTime, pageSilentMs = null).not())
        var left = 0
        for (look in 1..FrozenScreenWatch.HUNG_LOOKS) {
            if (looks.look(jobDone = false, lateMs = onTime, pageSilentMs = null)) {
                left = look
                break
            }
        }
        assertEquals(FrozenScreenWatch.HUNG_LOOKS, left)
        assertEquals(12_000L, FrozenScreenWatch.HUNG_LOOKS * FrozenScreenWatch.LOOK_EVERY_MS)
    }

    @Test
    fun aSlowMomentThatPassesIsNotAFreeze() {
        val looks = FrozenScreenWatch.Looks()
        repeat(50) {
            // The app's thread is busy for a few looks, then answers again.
            repeat(FrozenScreenWatch.HUNG_LOOKS - 1) { assertFalse(looks.look(jobDone = false, lateMs = onTime, pageSilentMs = null)) }
            assertFalse(looks.look(jobDone = true, lateMs = onTime, pageSilentMs = null))
        }
    }

    @Test
    fun aStarvedPhoneIsLeftAfterThreeLateLooksInARow() {
        val looks = FrozenScreenWatch.Looks()
        assertFalse(looks.look(jobDone = true, lateMs = late, pageSilentMs = null))
        assertFalse(looks.look(jobDone = true, lateMs = late, pageSilentMs = null))
        assertTrue(looks.look(jobDone = true, lateMs = late, pageSilentMs = null))
    }

    @Test
    fun lateLooksWithOnTimeOnesBetweenAreNotStarvation() {
        val looks = FrozenScreenWatch.Looks()
        repeat(50) {
            assertFalse(looks.look(jobDone = true, lateMs = late, pageSilentMs = null))
            assertFalse(looks.look(jobDone = true, lateMs = late * 3, pageSilentMs = null))
            assertFalse(looks.look(jobDone = true, lateMs = late - 1, pageSilentMs = null))
        }
    }

    @Test
    fun aPageThatLeavesTapsUnansweredForTwentySecondsIsLeft() {
        val looks = FrozenScreenWatch.Looks()
        assertFalse(looks.look(jobDone = true, lateMs = onTime, pageSilentMs = FrozenScreenWatch.PAGE_FROZEN_MS - 1))
        assertTrue(looks.look(jobDone = true, lateMs = onTime, pageSilentMs = FrozenScreenWatch.PAGE_FROZEN_MS))
        assertEquals(20_000L, FrozenScreenWatch.PAGE_FROZEN_MS)
    }

    @Test
    fun aPageNobodyTappedIsNeverLeftHoweverLongItTakes() {
        // The watch hands in null until the person taps: a slow phone may take minutes to open the board.
        val looks = FrozenScreenWatch.Looks()
        repeat(10_000) { assertFalse(looks.look(jobDone = true, lateMs = onTime, pageSilentMs = null)) }
    }

    @Test
    fun thePageRuleClosesTheAppAtMostOnceInTenMinutes() {
        val now = 1_800_000_000_000L
        // Never closed for the page, or long ago: the rule holds.
        assertTrue(FrozenScreenWatch.pageRuleRested(0L, now))
        assertTrue(FrozenScreenWatch.pageRuleRested(now - FrozenScreenWatch.PAGE_RULE_REST_MS, now))
        // Closed for it a moment ago: a phone that slow is not closed at every open.
        assertFalse(FrozenScreenWatch.pageRuleRested(now - 5_000L, now))
        assertFalse(FrozenScreenWatch.pageRuleRested(now - FrozenScreenWatch.PAGE_RULE_REST_MS + 1, now))
        // The phone's clock was set back: the rule holds, not off for good.
        assertTrue(FrozenScreenWatch.pageRuleRested(now + 86_400_000L, now))
        assertEquals(600_000L, FrozenScreenWatch.PAGE_RULE_REST_MS)
    }

    @Test
    fun leavingTheScreenForgetsWhatWasCounted() {
        val looks = FrozenScreenWatch.Looks()
        repeat(FrozenScreenWatch.HUNG_LOOKS - 1) { looks.look(jobDone = false, lateMs = late, pageSilentMs = null) }
        looks.reset()
        assertFalse(looks.look(jobDone = false, lateMs = late, pageSilentMs = null))
    }
}
