package com.corxlabs.automa

/**
 * Which app key the app tries, keeps or refuses for Automa on this phone.
 *
 * Any app on the phone can send the connect request Termux's launcher sends
 * (with a key), and any program can listen on Automa's port while Automa is
 * stopped. Such a program can prove a key it made up (and sent itself) as
 * easily as Termux proves a new one, and can claim to need no key at all. So:
 * the key the app keeps is never replaced without the person's tap, and an
 * address whose Automa once proved it holds the key is never opened unlocked.
 */
object KeyHandover {
    /** What to do with a connect request for the server this phone already uses that brings a key. */
    enum class Request {
        /** The app keeps no key for it yet: taken once the server proves it (as on a first link). */
        TAKE_WHEN_PROVEN,

        /** The same key the app keeps: nothing to take. */
        SAME_KEY,

        /** Another key than the one kept: the kept one is checked; if it no longer works, the person decides. */
        ASK_UNLESS_KEPT_KEY_WORKS,
    }

    fun request(requestKey: String, kept: String?): Request = when {
        kept == null -> Request.TAKE_WHEN_PROVEN
        kept == requestKey -> Request.SAME_KEY
        else -> Request.ASK_UNLESS_KEPT_KEY_WORKS
    }

    /** Whether the connect screen may act on a request by itself: it leaves the kept key as it is. */
    fun keepsKey(requestKey: String?, kept: String?): Boolean = requestKey == null || kept == null || kept == requestKey

    /**
     * The keys a connect tries, in order: a typed key alone; otherwise the kept
     * key first (a server that proves it is the one this phone uses, whatever
     * another app sent), then a handed-over one.
     */
    fun connectCandidates(typed: String?, kept: String?, handedOver: String?): List<String> =
        if (typed != null) listOf(typed) else listOfNotNull(kept, handedOver).distinct()

    /**
     * The keys tried when the board's page says it has none: the kept key; a
     * handed-over one only while none is kept (that page may not be Automa's).
     */
    fun recoveryCandidates(kept: String?, handedOver: String?): List<String> = listOfNotNull(kept ?: handedOver)

    /**
     * Whether an answer that the server needs no key is refused: an Automa at
     * this address proved it holds the kept key before, and Automa on this
     * phone is always locked, so this is another program on its port. A key
     * typed for it is the person's own choice and is checked as usual.
     */
    fun refuseUnlocked(locked: Boolean, typed: String?, kept: String?, provenBefore: Boolean): Boolean =
        !locked && typed == null && kept != null && provenBefore
}
