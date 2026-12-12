package com.corxlabs.automa

import java.util.concurrent.ExecutorService
import java.util.concurrent.RejectedExecutionException

/**
 * Background work for a screen. Once the screen is gone (its pool shut down)
 * new work is dropped instead of thrown at the caller: work that finished
 * after the screen closed (a share copied, a proof answered) queued more, and
 * the app crashed on RejectedExecutionException.
 */
class ClosingExecutor(private val pool: ExecutorService) : ExecutorService by pool {
    override fun execute(command: Runnable) {
        try {
            pool.execute(command)
        } catch (_: RejectedExecutionException) {
            // The screen is gone: nothing is left to do this for.
        }
    }
}
