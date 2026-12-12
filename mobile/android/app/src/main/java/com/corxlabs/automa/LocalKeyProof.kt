package com.corxlabs.automa

import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * The app key's challenge answers and run tokens, the same values as the
 * server's (server/src/auth/local-secret-proof.ts); the two must stay in step.
 *
 * Before the app key goes to Automa on this phone, the app sends a random
 * challenge to its /api/health and checks the answer: only a server holding
 * the key can compute it (see [ServerConfig.proveServer]). From Automa 1.9.23
 * the server also names its run (new at every start) in a second answer that
 * covers it, and the app's cookie then holds a token for that run instead of
 * the key: a cookie that reaches another program on the port after Automa
 * stopped opens nothing, since the next Automa accepts only its own run's.
 */
object LocalKeyProof {
    /** What a run token starts with; the app key never does (the server tells them apart by it). */
    const val RUN_TOKEN_PREFIX = "run1."

    private val RUN_ID = Regex("^[0-9a-f]{32}$")

    /** The first answer: apps and servers from before run tokens use only this one. */
    fun proofV1(secret: String, port: Int, nonce: String): String =
        hmacHex(secret, "automa-local-secret-proof:v1:$port:$nonce")

    /** The second answer, which also vouches for the server's run. */
    fun proofV2(secret: String, port: Int, nonce: String, runId: String): String =
        hmacHex(secret, "automa-local-secret-proof:v2:$port:$nonce:$runId")

    /** The token the app's cookie holds for [runId], in place of the key. */
    fun runToken(secret: String, runId: String): String =
        RUN_TOKEN_PREFIX + hmacHex(secret, "automa-local-secret-run:v1:$runId")

    /** A run id as the server makes one: 32 lowercase hex characters. */
    fun isRunId(value: String?): Boolean = value != null && RUN_ID.matches(value)

    /** How a server's answer to a challenge went (see [judge]). */
    data class Judged(
        /** The server answered at all (it holds some key, or claims to). */
        val answered: Boolean,
        /** The answer is right for this key. */
        val valid: Boolean,
        /** The run the server vouched for, when it gave the second answer and it is right. */
        val runId: String?,
    )

    /**
     * Judges the answer headers to [nonce]. The second answer, when there is
     * one, decides (and names the run); a wrong second answer is wrong even if
     * the first is right. A server from before run tokens gives only the first.
     */
    fun judge(secret: String, port: Int, nonce: String, v1: String?, v2: String?, runId: String?): Judged {
        val second = v2?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        val first = v1?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        if (second != null) {
            val run = runId?.trim()?.lowercase()
            if (!isRunId(run)) return Judged(answered = true, valid = false, runId = null)
            val ok = same(proofV2(secret, port, nonce, run!!), second)
            return Judged(answered = true, valid = ok, runId = if (ok) run else null)
        }
        if (first != null) return Judged(answered = true, valid = same(proofV1(secret, port, nonce), first), runId = null)
        return Judged(answered = false, valid = false, runId = null)
    }

    private fun same(expected: String, answer: String): Boolean =
        MessageDigest.isEqual(expected.toByteArray(Charsets.US_ASCII), answer.toByteArray(Charsets.US_ASCII))

    private fun hmacHex(secret: String, message: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(secret.toByteArray(Charsets.UTF_8), "HmacSHA256"))
        return mac.doFinal(message.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }
}
