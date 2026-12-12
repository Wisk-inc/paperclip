package com.corxlabs.automa

import java.security.SecureRandom
import java.util.Random
import java.util.concurrent.atomic.AtomicInteger

/**
 * Where Termux sends the answer to one RUN_COMMAND (Start, Safe start,
 * Troubleshoot): it answers through the PendingIntent it was given, as a
 * broadcast. Each request gets its own action, so only the request that asked
 * hears the answer. With one action shared by all of them, two requests in
 * flight (Automa starting while Troubleshoot runs) both took the first answer:
 * Troubleshoot showed `automa start`'s output as its report, and its own report
 * then reached no one.
 */
internal object TermuxReplies {
    /** For the whole app process, so a request made after the activity is recreated never reuses a number. */
    private val numbers = Numbers(SecureRandom())

    /** One request: its PendingIntent request code, and the broadcast action its answer comes back on. */
    class Request(val code: Int, val action: String)

    fun newRequest(packageName: String): Request = numbers.next(packageName)

    /**
     * The numbers of one app process. Each process starts somewhere new and
     * names itself in the action: counting from 1 again after Android ended
     * the app, a new request matched one still waiting in Termux from before
     * (Android takes them for the same PendingIntent), and took its answer.
     */
    class Numbers(random: Random) {
        private val process = (1..8).map { "0123456789abcdef"[random.nextInt(16)] }.joinToString("")
        private val next = AtomicInteger(random.nextInt(1 shl 24))

        fun next(packageName: String): Request {
            val code = next.incrementAndGet()
            return Request(code, "$packageName.TERMUX_RESULT.$process.$code")
        }
    }
}

/**
 * Whether Termux refuses other apps' commands (allow-external-apps off), as
 * the app remembers it: while it does, the app's own background starts don't
 * ask again (that only makes Termux show its error report). Remembered on a
 * refusal; forgotten as soon as Termux answers anything else, since it then
 * took the command. No answer yet, or Android not letting the request through,
 * says nothing either way. (Only a person's Try again, Safe start or
 * Troubleshoot asks while it is remembered.)
 */
internal object TermuxRefusal {
    fun after(remembered: Boolean, reason: String?, fromTermux: Boolean): Boolean = when {
        reason == "not_allowed" -> true
        fromTermux -> false
        else -> remembered
    }
}
