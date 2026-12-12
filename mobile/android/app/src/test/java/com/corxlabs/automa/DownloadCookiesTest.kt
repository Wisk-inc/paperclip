package com.corxlabs.automa

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Cookies ignore ports: a download redirected to another port on the phone took the app's cookies along. */
class DownloadCookiesTest {
    @Test
    fun onlyTheServersOwnAddressGetsTheCookies() {
        val server = "http://127.0.0.1:3100"
        assertTrue(Downloads.sendsCookies("http://127.0.0.1:3100/api/assets/1/content", server))
        // A Studio preview's app on another port, where a download's redirect may point.
        assertFalse(Downloads.sendsCookies("http://127.0.0.1:5173/download", server))
        // Another scheme, another host, or no server.
        assertFalse(Downloads.sendsCookies("https://127.0.0.1:3100/x", server))
        assertFalse(Downloads.sendsCookies("http://example.com/x", server))
        assertFalse(Downloads.sendsCookies("http://127.0.0.1:3100/x", null))
        // A default port is the same address written two ways.
        assertTrue(Downloads.sendsCookies("https://automa.example.com:443/files/a", "https://automa.example.com"))
        assertTrue(Downloads.sendsCookies("HTTPS://Automa.Example.com/files/a", "https://automa.example.com"))
    }
}
