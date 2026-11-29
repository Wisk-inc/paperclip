package com.corxlabs.automa

import android.app.ActivityManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import java.util.concurrent.atomic.AtomicLong

/**
 * Leaves the app when its screen has stopped answering, so the person is never
 * held on a screen that takes no taps.
 *
 * Three things are watched, from a thread of its own, and only while the app
 * is on screen:
 *  - the app's own thread: it is handed a small job every look, and one that is
 *    still not done several looks later means the app is hung;
 *  - the page: Android says when the page's renderer stops answering taps and
 *    scripts ([pageUnresponsive]). That alone is not enough to leave (a slow
 *    phone can take a while to open the board): the person must also have
 *    tapped since, and the page must have stayed silent for [PAGE_FROZEN_MS];
 *  - the phone: when this thread itself is let run seconds late, look after
 *    look, the phone is starved (most often of memory) and nothing on it
 *    answers.
 *
 * Leaving closes the app's task and ends its process, page renderer included:
 * that is also the memory a struggling phone needs back. Automa in Termux
 * keeps running. The next open says why the app closed ([consumeClosedNotice]).
 */
internal class FrozenScreenWatch(context: Context) {
    companion object {
        /** How often the watch looks. */
        const val LOOK_EVERY_MS = 2_000L

        /** Looks in a row that found the app's own thread not answering (about 12 seconds). */
        const val HUNG_LOOKS = 6

        /** How long the page may leave taps unanswered. */
        const val PAGE_FROZEN_MS = 20_000L

        /** A look this late means this thread was not let run; three in a row mean the phone is starved. */
        const val LATE_LOOK_MS = 4_000L
        const val LATE_LOOKS = 3

        private const val PREFS = "automa"
        private const val PREF_CLOSED_FROZEN = "closedBecauseFrozen"

        /** True once after the watch closed the app: the next open says so. */
        fun consumeClosedNotice(context: Context): Boolean {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            if (!prefs.getBoolean(PREF_CLOSED_FROZEN, false)) return false
            prefs.edit().remove(PREF_CLOSED_FROZEN).apply()
            return true
        }
    }

    /**
     * What the looks add up to, kept apart from threads and Android so it can
     * be tested as it is. One [look] is made every [LOOK_EVERY_MS] while the app
     * is on screen; it answers whether to leave.
     */
    internal class Looks {
        private var hung = 0
        private var late = 0

        /** The app left the screen: what was counted no longer says anything. */
        fun reset() {
            hung = 0
            late = 0
        }

        /**
         * [jobDone]: the app's own thread ran the job the last look handed it.
         * [lateMs]: how much later than asked this look was let run.
         * [pageSilentMs]: how long the page has left taps unanswered; null
         * while it answers, or while nobody has tapped since it stopped.
         */
        fun look(jobDone: Boolean, lateMs: Long, pageSilentMs: Long?): Boolean {
            hung = if (jobDone) 0 else hung + 1
            late = if (lateMs >= LATE_LOOK_MS) late + 1 else 0
            return hung >= HUNG_LOOKS || late >= LATE_LOOKS || (pageSilentMs != null && pageSilentMs >= PAGE_FROZEN_MS)
        }
    }

    private val app = context.applicationContext
    private val main = Handler(Looper.getMainLooper())

    /** The number of the last job the app's own thread ran. */
    private val ran = AtomicLong(0)

    @Volatile private var onScreen = false
    @Volatile private var stopped = false

    /** When the page stopped answering (uptime), 0 while it answers. */
    @Volatile private var pageSilentSince = 0L

    /** The person tapped after the page stopped answering. */
    @Volatile private var tappedWhileSilent = false

    private var thread: Thread? = null

    fun start() {
        if (thread != null) return
        thread = Thread({ watch() }, "automa-frozen-screen-watch").apply {
            isDaemon = true
            start()
        }
    }

    fun stop() {
        stopped = true
        thread?.interrupt()
    }

    /** The app came to the screen, or left it: nothing is watched while it is away. */
    fun onScreen(visible: Boolean) {
        onScreen = visible
        if (!visible) pageResponsive()
    }

    /** Android: the page's renderer does not answer taps or scripts. Called again while it stays so. */
    fun pageUnresponsive() {
        if (pageSilentSince == 0L) {
            tappedWhileSilent = false
            pageSilentSince = SystemClock.uptimeMillis()
        }
    }

    fun pageResponsive() {
        pageSilentSince = 0L
        tappedWhileSilent = false
    }

    /** The person put a finger on the screen. */
    fun tapped() {
        if (pageSilentSince != 0L) tappedWhileSilent = true
    }

    private fun watch() {
        val looks = Looks()
        var sent = 0L
        var lookedAt = SystemClock.uptimeMillis()
        while (!stopped) {
            try {
                Thread.sleep(LOOK_EVERY_MS)
            } catch (interrupted: InterruptedException) {
                return
            }
            val now = SystemClock.uptimeMillis()
            val late = now - lookedAt - LOOK_EVERY_MS
            lookedAt = now
            if (!onScreen) {
                sent = 0L
                looks.reset()
                continue
            }
            val jobDone = sent == 0L || ran.get() >= sent
            val silentSince = pageSilentSince
            val pageSilentMs = if (silentSince != 0L && tappedWhileSilent) now - silentSince else null
            if (looks.look(jobDone, late, pageSilentMs)) {
                leave()
                return
            }
            // One job waits at a time: a hung thread is not handed a pile of them.
            if (jobDone) {
                sent += 1
                val number = sent
                main.post { ran.set(number) }
            }
        }
    }

    private fun leave() {
        // Written at once: the process ends a few lines down.
        app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(PREF_CLOSED_FROZEN, true).commit()
        // Asked of Android from this thread: the app's own thread may be the one that is hung.
        runCatching {
            (app.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).appTasks.forEach { it.finishAndRemoveTask() }
        }
        Process.killProcess(Process.myPid())
    }
}
