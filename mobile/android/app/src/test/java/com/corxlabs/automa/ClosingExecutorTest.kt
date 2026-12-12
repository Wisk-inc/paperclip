package com.corxlabs.automa

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** Work that comes after the screen closed is dropped, never thrown at the caller (it crashed the app). */
class ClosingExecutorTest {
    @Test
    fun runsWorkWhileOpenAndDropsItOnceClosed() {
        val pool = Executors.newFixedThreadPool(2)
        val executor = ClosingExecutor(pool)
        val ran = AtomicInteger()
        val done = CountDownLatch(1)
        executor.execute {
            ran.incrementAndGet()
            done.countDown()
        }
        assertTrue(done.await(2, TimeUnit.SECONDS))
        pool.shutdown()
        // Called from a callback that finished after the screen closed: no exception, nothing runs.
        executor.execute { ran.incrementAndGet() }
        assertTrue(pool.awaitTermination(2, TimeUnit.SECONDS))
        assertEquals(1, ran.get())
    }
}
