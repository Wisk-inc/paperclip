package com.corxlabs.automa

import org.junit.Assert.assertEquals
import org.junit.Test

/** A page that crashes the renderer was loaded again at once, every time. */
class RendererCrashesTest {
    @Test
    fun aPageThatKeepsCrashingTheRendererIsNotOpenedAgainAndAgain() {
        val crashes = RendererCrashes(windowMs = 60_000)
        assertEquals(RendererCrashes.Next.RELOAD_PAGE, crashes.ended(0))
        assertEquals(RendererCrashes.Next.START_PAGE, crashes.ended(10_000))
        assertEquals(RendererCrashes.Next.CONNECT_SCREEN, crashes.ended(20_000))
        assertEquals(RendererCrashes.Next.CONNECT_SCREEN, crashes.ended(30_000))
    }

    @Test
    fun crashesFarApartAreEachAFirst() {
        val crashes = RendererCrashes(windowMs = 60_000)
        assertEquals(RendererCrashes.Next.RELOAD_PAGE, crashes.ended(0))
        assertEquals(RendererCrashes.Next.RELOAD_PAGE, crashes.ended(61_000))
        assertEquals(RendererCrashes.Next.RELOAD_PAGE, crashes.ended(200_000))
    }
}
