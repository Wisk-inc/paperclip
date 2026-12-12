package com.corxlabs.automa

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The app and the server compute the same answers and run tokens. The values
 * below are the server's own (server/src/__tests__/local-secret-proof.test.ts
 * checks the very same ones), so the two can't drift apart unnoticed.
 */
class LocalKeyProofTest {
    private val secret = "a".repeat(48)
    private val nonce = "0123456789abcdef0123456789abcdef"
    private val run = "00112233445566778899aabbccddeeff"
    private val v1 = "47d9d1bb3db95b634b4a79836243e09d31a5567cdfa445d871b81416ba73d857"
    private val v2 = "9a7241bbe501468182dbb934d084f31367e6a2c23af7f5c8d5143e1383c6f34f"

    @Test
    fun matchesTheServersValues() {
        assertEquals(v1, LocalKeyProof.proofV1(secret, 3100, nonce))
        assertEquals(v2, LocalKeyProof.proofV2(secret, 3100, nonce, run))
        assertEquals("run1.6d98ef852feb8b7f78decd64197f9fcc50002bd3ff94fe173e3c8aead75eea7f", LocalKeyProof.runToken(secret, run))
    }

    @Test
    fun aRightSecondAnswerNamesTheRun() {
        val judged = LocalKeyProof.judge(secret, 3100, nonce, v1 = v1, v2 = v2.uppercase(), runId = " $run ")
        assertTrue(judged.answered)
        assertTrue(judged.valid)
        assertEquals(run, judged.runId)
    }

    @Test
    fun anOlderAutomaIsJudgedByItsFirstAnswerAndNamesNoRun() {
        val judged = LocalKeyProof.judge(secret, 3100, nonce, v1 = v1, v2 = null, runId = null)
        assertTrue(judged.valid)
        assertNull(judged.runId)
    }

    @Test
    fun aWrongSecondAnswerIsWrongEvenWithARightFirstOne() {
        // Another run named than the one the answer covers.
        val otherRun = "ffeeddccbbaa99887766554433221100"
        assertFalse(LocalKeyProof.judge(secret, 3100, nonce, v1 = v1, v2 = v2, runId = otherRun).valid)
        // A run that is not one the server makes.
        assertFalse(LocalKeyProof.judge(secret, 3100, nonce, v1 = v1, v2 = v2, runId = "not-a-run").valid)
        // Another port: an answer relayed from a server elsewhere.
        assertFalse(LocalKeyProof.judge(secret, 3101, nonce, v1 = v1, v2 = v2, runId = run).valid)
        // Another key.
        assertFalse(LocalKeyProof.judge("b".repeat(48), 3100, nonce, v1 = v1, v2 = v2, runId = run).valid)
    }

    @Test
    fun noAnswerIsNoAnswer() {
        val judged = LocalKeyProof.judge(secret, 3100, nonce, v1 = null, v2 = "  ", runId = run)
        assertFalse(judged.answered)
        assertFalse(judged.valid)
    }

    @Test
    fun aTokenIsNeverTheKeyAndDiffersByRun() {
        val token = LocalKeyProof.runToken(secret, run)
        assertTrue(token.startsWith(LocalKeyProof.RUN_TOKEN_PREFIX))
        assertFalse(token.contains(secret))
        assertFalse(token == LocalKeyProof.runToken(secret, "ffeeddccbbaa99887766554433221100"))
    }
}
