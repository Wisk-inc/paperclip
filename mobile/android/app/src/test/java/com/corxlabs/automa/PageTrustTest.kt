package com.corxlabs.automa

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * A page at a keyed address on the phone uses device methods only once the
 * server proved itself for that page load: another program can serve a page
 * on Automa's port while Automa is stopped.
 */
class PageTrustTest {
    @Test
    fun pagesWithNothingToProveAreTrustedAtOnce() {
        val trust = PageTrust(waitMs = 50)
        assertTrue(trust.await())
        trust.begin(needsProof = false)
        assertTrue(trust.await())
    }

    @Test
    fun aPageWaitsForItsProofAndGoesByIt() {
        val trust = PageTrust(waitMs = 5000)
        val load = trust.begin(needsProof = true)
        val pool = Executors.newSingleThreadExecutor()
        try {
            val answer = pool.submit<Boolean> { trust.await() }
            Thread.sleep(50)
            assertFalse(answer.isDone)
            trust.settle(load, ok = true)
            assertTrue(answer.get(2, TimeUnit.SECONDS))
        } finally {
            pool.shutdownNow()
        }
        val refused = trust.begin(needsProof = true)
        trust.settle(refused, ok = false)
        assertFalse(trust.await())
    }

    @Test
    fun noProofInTimeIsNoTrust() {
        val trust = PageTrust(waitMs = 30)
        trust.begin(needsProof = true)
        assertFalse(trust.await())
    }

    @Test
    fun anEarlierPagesProofNeverDecidesForTheNextPage() {
        val trust = PageTrust(waitMs = 30)
        val first = trust.begin(needsProof = true)
        val second = trust.begin(needsProof = true)
        // The first page's proof (from the real Automa) comes in after the second page started loading.
        trust.settle(first, ok = true)
        assertFalse(trust.await())
        trust.settle(second, ok = true)
        assertTrue(trust.await())
    }
}
