package com.corxlabs.automa

/**
 * What the app does when the page's renderer ends (it crashed, or Android
 * reclaimed it). The page used to be loaded again at once, every time: a page
 * that crashes the renderer did so over and over, and the last page was
 * reopened each time.
 */
class RendererCrashes(private val windowMs: Long = WINDOW_MS) {
    enum class Next {
        /** The first in a while: the page the person was on, again. */
        RELOAD_PAGE,

        /** The second within a minute: the board's start page, not the page that may be the cause. */
        START_PAGE,

        /** More: the connect screen, which is the app's own page. */
        CONNECT_SCREEN,
    }

    private val ends = ArrayDeque<Long>()

    /** The renderer ended at [now] (elapsed milliseconds). */
    fun ended(now: Long): Next {
        while (ends.isNotEmpty() && now - ends.first() > windowMs) ends.removeFirst()
        ends.addLast(now)
        return when (ends.size) {
            1 -> Next.RELOAD_PAGE
            2 -> Next.START_PAGE
            else -> Next.CONNECT_SCREEN
        }
    }

    companion object {
        const val WINDOW_MS = 60_000L
    }
}
