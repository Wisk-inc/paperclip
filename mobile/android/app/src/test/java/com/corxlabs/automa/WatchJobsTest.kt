package com.corxlabs.automa

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A hang right after coming back to the screen is seen at the first job, not after a whole visit's worth. */
class WatchJobsTest {
    @Test
    fun aJobThatNeverRunsIsSeenAtOnceAfterALongVisit() {
        val jobs = WatchJobs()
        assertTrue(jobs.done())
        // A long visit: a hundred jobs sent, each run in turn.
        repeat(100) {
            val number = jobs.next()
            jobs.ran(number)
            assertTrue(jobs.done())
        }
        // Away and back: the app's own thread hangs before it runs the next job.
        jobs.next()
        assertFalse(jobs.done())
    }
}
