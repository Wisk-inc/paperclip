package com.corxlabs.automa

/**
 * The app's own pages (the connect screen and its legal pages) at
 * [MainActivity.ASSETS_HOST]. The app opens them itself (loadUrl, which never
 * asks [allowsNavigation]); a page may only move between them. A server's page
 * that sent the person there could make the connect screen say anything (its
 * ?error= text, such as "run this command in Termux"), so that navigation is
 * refused.
 */
object AppPages {
    /** Whether a page at [fromHost] may navigate to [toHost], when [toHost] is the app's own. */
    fun allowsNavigation(fromHost: String?, toHost: String?, assetsHost: String): Boolean =
        toHost != assetsHost || fromHost == assetsHost
}
