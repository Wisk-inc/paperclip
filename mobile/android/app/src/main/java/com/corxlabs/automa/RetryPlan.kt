package com.corxlabs.automa

/** What Try now (or the network coming back) does for the server's page. */
enum class RetryPlan {
    /** Automa is still starting: the "starting" sheet stays, and the server is asked now. */
    ASK_KEEP_SHEET,

    /** The page is fine (only the network went away): it reconnects on its own; the server is asked. */
    ASK,

    /** The page itself failed to load: loaded again. */
    RELOAD,

    /** Not on the server's page: the last page (or the server) is opened. */
    OPEN;

    companion object {
        /**
         * [wasStarting]: the sheet up says Automa is starting (read before the
         * sheet is touched: read after it was removed, it always said no, and
         * Try now reloaded the page in the middle of Automa's start, losing
         * what was typed). [onServerPage]: the server's page is shown.
         * [mainFrameFailures]: loads of the page itself that failed.
         */
        fun decide(wasStarting: Boolean, onServerPage: Boolean, mainFrameFailures: Int): RetryPlan = when {
            onServerPage && wasStarting -> ASK_KEEP_SHEET
            onServerPage && mainFrameFailures == 0 -> ASK
            onServerPage -> RELOAD
            else -> OPEN
        }
    }
}
