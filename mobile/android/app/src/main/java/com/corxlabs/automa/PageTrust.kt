package com.corxlabs.automa

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Whether the page now shown on the server's address may use the phone's
 * device methods (its shared folder, shares sent to Automa, notifications,
 * downloads, Google sign-in).
 *
 * At an address on this phone whose Automa holds the app's key, any program
 * can serve a page while Automa is stopped, and that page would get the
 * bridge's page key like Automa's own. So each page load there proves the
 * server again ([begin], then [settle] with the proof), and device methods
 * wait for that proof, briefly, before they answer ([await]). Elsewhere
 * (a server on the network, the app's own pages) there is nothing to prove.
 */
class PageTrust(private val waitMs: Long = DEFAULT_WAIT_MS) {
    private var generation = 0L
    private var settled = CountDownLatch(0)
    private var trusted = true

    /** A page started loading; [needsProof]: it is at a keyed address on this phone. Returns its generation. */
    @Synchronized
    fun begin(needsProof: Boolean): Long {
        generation += 1
        trusted = !needsProof
        settled = CountDownLatch(if (needsProof) 1 else 0)
        return generation
    }

    /** The proof for page load [forGeneration] came back; a later page load's proof decides for that one. */
    @Synchronized
    fun settle(forGeneration: Long, ok: Boolean) {
        if (forGeneration != generation) return
        trusted = ok
        settled.countDown()
    }

    /** Whether the current page may use device methods; waits up to the limit for its proof. */
    fun await(): Boolean {
        val latch = synchronized(this) { settled }
        val done = latch.await(waitMs, TimeUnit.MILLISECONDS)
        return synchronized(this) { done && latch === settled && trusted }
    }

    companion object {
        /** A proof on this phone takes milliseconds; a server that takes longer is not one to trust yet. */
        const val DEFAULT_WAIT_MS = 4000L
    }
}
