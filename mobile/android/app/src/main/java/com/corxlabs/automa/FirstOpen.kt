package com.corxlabs.automa

/**
 * What the first open does about Termux once Android's notification question
 * is answered. Kept apart from the activity so the rule can be tested: a
 * request to run something in Termux that came while that question was up is
 * held back for it (Android shows one question at a time), and nothing else
 * would ever reply to it.
 */
internal object FirstOpen {
    /**
     * @property runWaiting the permission is there: what waited runs now.
     * @property ask put Android's "run commands in Termux?" question.
     * @property battery Termux's battery setting follows (after [ask]'s answer when that is put).
     */
    data class TermuxPlan(val runWaiting: Boolean, val ask: Boolean, val battery: Boolean)

    /**
     * @param wanted this phone's Termux runs Automa: Termux is installed and
     *   the app does not follow a server on another computer.
     * @param allowed Automa may already run commands in Termux.
     * @param waiting a request is held back for the question.
     * @param askedBefore the first open put the question on an earlier day.
     */
    fun termuxPlan(wanted: Boolean, allowed: Boolean, waiting: Boolean, askedBefore: Boolean) = TermuxPlan(
        runWaiting = allowed && waiting,
        // Whatever else holds, a request that waits gets its question: before, an app that
        // follows another computer's server returned here and the request never heard back.
        ask = !allowed && (waiting || (wanted && !askedBefore)),
        battery = wanted,
    )
}
