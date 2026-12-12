package com.corxlabs.automa

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Any app can send Termux's connect request with a key, and a program on
 * Automa's port (while Automa is stopped) can prove a key it made up or claim
 * to need none. The key the app keeps must never change without a tap, and an
 * address whose Automa proved itself is never opened unlocked.
 */
class KeyHandoverTest {
    private val kept = "kept-key-0123456789abcdef"
    private val other = "sent-key-0123456789abcdef"

    @Test
    fun aRequestNeverReplacesTheKeptKeyByItself() {
        assertEquals(KeyHandover.Request.ASK_UNLESS_KEPT_KEY_WORKS, KeyHandover.request(other, kept))
        assertEquals(KeyHandover.Request.SAME_KEY, KeyHandover.request(kept, kept))
        // Nothing kept yet: taken once the server proves it, as on a first link.
        assertEquals(KeyHandover.Request.TAKE_WHEN_PROVEN, KeyHandover.request(other, null))
    }

    @Test
    fun theConnectScreenActsByItselfOnlyWhenTheKeptKeyStays() {
        assertTrue(KeyHandover.keepsKey(null, kept))
        assertTrue(KeyHandover.keepsKey(kept, kept))
        assertTrue(KeyHandover.keepsKey(other, null))
        assertFalse(KeyHandover.keepsKey(other, kept))
    }

    @Test
    fun aConnectTriesTheKeptKeyBeforeAHandedOverOne() {
        assertEquals(listOf(kept, other), KeyHandover.connectCandidates(typed = null, kept = kept, handedOver = other))
        assertEquals(listOf(kept), KeyHandover.connectCandidates(typed = null, kept = kept, handedOver = kept))
        assertEquals(listOf(other), KeyHandover.connectCandidates(typed = null, kept = null, handedOver = other))
        // A typed key is the person's own: it alone is tried.
        assertEquals(listOf("typed-key-0123456789"), KeyHandover.connectCandidates(typed = "typed-key-0123456789", kept = kept, handedOver = other))
    }

    @Test
    fun theBoardsPageGetsTheKeptKeyOnly() {
        assertEquals(listOf(kept), KeyHandover.recoveryCandidates(kept = kept, handedOver = other))
        assertEquals(listOf(other), KeyHandover.recoveryCandidates(kept = null, handedOver = other))
        assertEquals(emptyList<String>(), KeyHandover.recoveryCandidates(kept = null, handedOver = null))
    }

    @Test
    fun anUnlockedAnswerWhereAutomaProvedItselfIsRefused() {
        assertTrue(KeyHandover.refuseUnlocked(locked = false, typed = null, kept = kept, provenBefore = true))
        // Locked servers prove themselves as usual.
        assertFalse(KeyHandover.refuseUnlocked(locked = true, typed = null, kept = kept, provenBefore = true))
        // No key kept, or one never proven there: a server that needs no key is opened as before.
        assertFalse(KeyHandover.refuseUnlocked(locked = false, typed = null, kept = null, provenBefore = false))
        assertFalse(KeyHandover.refuseUnlocked(locked = false, typed = null, kept = kept, provenBefore = false))
        // A typed key: the person's own choice.
        assertFalse(KeyHandover.refuseUnlocked(locked = false, typed = other, kept = kept, provenBefore = true))
    }
}
