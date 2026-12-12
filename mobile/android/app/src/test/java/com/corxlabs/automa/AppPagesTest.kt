package com.corxlabs.automa

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A server's page sent the person to the connect screen with words of its own (?error=). */
class AppPagesTest {
    private val assets = "appassets.androidplatform.net"

    @Test
    fun onlyTheAppsOwnPagesMoveBetweenTheAppsOwnPages() {
        // The connect screen opening its legal pages.
        assertTrue(AppPages.allowsNavigation(assets, assets, assets))
        // A server's page (or any other) sending the person to the connect screen.
        assertFalse(AppPages.allowsNavigation("127.0.0.1", assets, assets))
        assertFalse(AppPages.allowsNavigation("automa.example.com", assets, assets))
        assertFalse(AppPages.allowsNavigation(null, assets, assets))
        // Anywhere else is not the app's own page: decided elsewhere.
        assertTrue(AppPages.allowsNavigation("127.0.0.1", "127.0.0.1", assets))
    }
}
