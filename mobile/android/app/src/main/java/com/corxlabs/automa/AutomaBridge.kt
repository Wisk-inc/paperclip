package com.corxlabs.automa

import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceResponse
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.FileInputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ExecutorService

/**
 * `window.AutomaNative` — the contract implemented by ui/src/lib/automa-native.ts.
 *
 * Methods run on the WebView's JavaBridge thread. Every method takes the page
 * key first: Android injects a JavaScript interface into every frame of the
 * WebView, including sandboxed previews of apps built in Studio and anything
 * else shown in a frame, so the key (handed only to the app's own pages, see
 * [MainActivity.installPageKey]) is what keeps those frames out. Device
 * methods answer only the configured Automa server, connect methods only the
 * bundled connect screen. Device file bytes never travel through this bridge
 * as strings; the page fetches them from same-origin URLs under
 * [NATIVE_PREFIX] that [intercept] serves locally. The one way in is a file
 * the page itself made (an export), which comes in bounded chunks.
 */
/** The largest file a page may save through [AutomaBridge.beginDownload]. */
private const val MAX_DOWNLOAD_BYTES = 2L * 1024 * 1024 * 1024

/** Health check outcomes where nothing that speaks HTTP answered at all. */
private val SILENT_KINDS = setOf(
    ServerConfig.HealthKind.REFUSED,
    ServerConfig.HealthKind.TIMEOUT,
    ServerConfig.HealthKind.RESET,
    ServerConfig.HealthKind.NOT_FOUND,
)

class AutomaBridge(
    private val activity: MainActivity,
    private val config: ServerConfig,
    private val sharedFolder: SharedFolder,
    private val incoming: IncomingShares,
    private val executor: ExecutorService,
    private val googleSignIn: GoogleSignIn,
) {
    /** Per-process secret in native file URLs, so only this page's scripts can build them. */
    private val token = UUID.randomUUID().toString().replace("-", "")

    private val installedApps = InstalledApps(activity)

    /** Per-process key the app's own pages receive as `window.__automaKey`; every method needs it. */
    val pageKey: String = UUID.randomUUID().toString().replace("-", "")

    /** Origin of the page currently shown; written on the main thread by the WebViewClient. */
    @Volatile
    var pageOrigin: String? = null

    private fun keyOk(key: String?): Boolean =
        key != null && MessageDigest.isEqual(key.toByteArray(Charsets.UTF_8), pageKey.toByteArray(Charsets.UTF_8))

    /**
     * The page now shown proved itself for this load, when it is at a keyed
     * address on this phone (see [PageTrust]); device methods wait for that.
     */
    val pageTrust = PageTrust()

    private fun onServerPage(key: String?): Boolean =
        keyOk(key) && pageOrigin != null && pageOrigin == config.serverOrigin() && pageTrust.await()
    private fun onConnectPage(key: String?): Boolean = keyOk(key) && pageOrigin == MainActivity.ASSETS_ORIGIN
    private fun onAppPage(key: String?): Boolean = onServerPage(key) || onConnectPage(key)

    private fun error(message: String) = JSONObject().put("ok", false).put("error", message).toString()

    /**
     * Why a connect failed, for the connect screen: the sentence, plus what the
     * waiting screen needs without reading the sentence. `starting`: Automa
     * answered that it is starting up, with the step it says it is on (Automa
     * 1.9.10 on). `silent`: Automa on this phone did not answer at all.
     */
    private fun healthFailure(url: String, health: ServerConfig.HealthResult): String {
        val reply = JSONObject().put("ok", false).put("error", ServerConfig.explain(url, health))
        // The address is this phone (127.0.0.1, or its own Wi-Fi address): the connect
        // screen opens "Run Automa on this phone". Said here, not guessed from the
        // words: a computer's errors say "this phone" too ("this phone is on the same Wi-Fi").
        val host = Uri.parse(url).host ?: ""
        if (ServerConfig.isLoopback(url) || ServerConfig.isThisPhone(host)) reply.put("thisPhone", true)
        when {
            health.kind == ServerConfig.HealthKind.UNHEALTHY -> {
                reply.put("starting", true)
                health.startup?.let { startup ->
                    startup.label?.let { reply.put("step", it) }
                    startup.seconds?.let { reply.put("seconds", it) }
                    startup.stepSeconds?.let { reply.put("stepSeconds", it) }
                    startup.number?.let { reply.put("stepNumber", it) }
                    startup.total?.let { reply.put("stepTotal", it) }
                }
            }
            ServerConfig.isLoopback(url) && health.kind in SILENT_KINDS -> reply.put("silent", true)
        }
        return reply.toString()
    }

    fun resolve(callId: String, json: String) {
        val script = "window.__automaNative && window.__automaNative.resolve(${JSONObject.quote(callId)}, ${JSONObject.quote(json)})"
        activity.runOnUiThread { activity.evaluate(script) }
    }

    // ─── Device (Automa server pages only) ─────────────────────────────────

    @JavascriptInterface
    fun getInfo(key: String?): String {
        if (!onServerPage(key)) return "null"
        return JSONObject()
            .put("clientKey", config.clientKey)
            .put("deviceName", deviceName())
            .put("platform", "android")
            .put("appVersion", BuildConfig.VERSION_NAME)
            .put("buildTime", BuildConfig.BUILD_TIME)
            .put("phoneAddress", ServerConfig.localNetworkAddress() ?: JSONObject.NULL)
            .put("sdkInt", Build.VERSION.SDK_INT)
            .toString()
    }

    private fun deviceName(): String {
        val userName = runCatching { Settings.Global.getString(activity.contentResolver, Settings.Global.DEVICE_NAME) }.getOrNull()
        if (!userName.isNullOrBlank()) return userName.take(120)
        val maker = Build.MANUFACTURER.replaceFirstChar { it.uppercase() }
        val model = Build.MODEL
        return (if (model.startsWith(maker, ignoreCase = true)) model else "$maker $model").take(120)
    }

    /** The shared folder is the server's it was shared with: no other server sees or reads it. */
    private fun folderOnThisServer(): Boolean = sharedFolder.belongsTo(config.serverOrigin())

    @JavascriptInterface
    fun getSharedFolder(key: String?): String =
        if (onServerPage(key) && folderOnThisServer()) sharedFolder.describeJson() else "null"

    @JavascriptInterface
    fun pickSharedFolder(key: String?, callId: String) {
        if (!onServerPage(key)) return resolve(callId, error("Not available on this page"))
        activity.runOnUiThread { activity.pickFolder(callId, null) }
    }

    /** Shares a folder with one organization on this server (1.9.6 and newer pages). */
    @JavascriptInterface
    fun pickSharedFolderFor(key: String?, callId: String, companyId: String?) {
        if (!onServerPage(key)) return resolve(callId, error("Not available on this page"))
        val company = companyId?.trim()?.takeIf { it.isNotEmpty() && it.length <= 64 } ?: return resolve(callId, error("Pick an organization first"))
        activity.runOnUiThread { activity.pickFolder(callId, company) }
    }

    /** Gives a folder shared before 1.9.6 (no organization yet) to the organization that was using it. */
    @JavascriptInterface
    fun claimSharedFolder(key: String?, companyId: String?): String {
        if (!onServerPage(key) || !folderOnThisServer()) return "null"
        companyId?.trim()?.takeIf { it.isNotEmpty() && it.length <= 64 }?.let(sharedFolder::claimFor)
        return sharedFolder.describeJson()
    }

    @JavascriptInterface
    fun clearSharedFolder(key: String?) {
        if (onServerPage(key) && folderOnThisServer()) sharedFolder.clear()
    }

    @JavascriptInterface
    fun listSharedFolder(key: String?, callId: String) {
        if (!onServerPage(key)) return resolve(callId, error("Not available on this page"))
        if (!folderOnThisServer()) return resolve(callId, error("No folder is shared"))
        executor.execute { resolve(callId, sharedFolder.listJson()) }
    }

    @JavascriptInterface
    fun sharedFileUrl(key: String?, path: String): String =
        if (onServerPage(key) && folderOnThisServer()) "$NATIVE_PREFIX/shared/$token?path=${Uri.encode(path)}" else ""

    /** Launchable apps on this phone for the App Inspector picker; icons and APKs come from native URLs. */
    @JavascriptInterface
    fun listInstalledApps(key: String?, callId: String) {
        if (!onServerPage(key)) return resolve(callId, error("Not available on this page"))
        executor.execute {
            val reply = runCatching {
                installedApps.listJson(
                    iconUrl = { "$NATIVE_PREFIX/appicon/$token/${Uri.encode(it)}" },
                    apkUrl = { "$NATIVE_PREFIX/apk/$token/${Uri.encode(it)}" },
                )
            }.getOrElse { error(it.message ?: "Could not list the apps on this phone") }
            resolve(callId, reply)
        }
    }

    @JavascriptInterface
    fun getIncomingShares(key: String?): String =
        if (onServerPage(key)) incoming.toJson { "$NATIVE_PREFIX/incoming/$token/${it.id}" } else "[]"

    @JavascriptInterface
    fun clearIncomingShares(key: String?) {
        if (onServerPage(key)) incoming.clear()
    }

    /** The page registered this phone as [deviceId] on this server: its notifications come from here. */
    @JavascriptInterface
    fun rememberPushDevice(key: String?, deviceId: String?) {
        if (!onServerPage(key)) return
        val id = deviceId?.trim()?.takeIf { it.isNotEmpty() && it.length <= 64 } ?: return
        config.serverOrigin()?.let { Push.rememberDevice(activity, id, it) }
    }

    /** Drops one share once it went up, so a retry sends only what is left (1.9.6 and newer). */
    @JavascriptInterface
    fun removeIncomingShare(key: String?, id: String?) {
        if (onServerPage(key) && !id.isNullOrBlank()) incoming.remove(id)
    }

    @JavascriptInterface
    fun setDarkTheme(key: String?, dark: Boolean) {
        if (onAppPage(key)) activity.runOnUiThread { activity.applyTheme(dark) }
    }

    /**
     * The person's language choice on the board (1.9.14): "auto" or a code
     * ("es", "pt-BR"). Kept for the connect screen; on Android 13+ the app's
     * own screens follow it (see [AppLanguage]).
     */
    @JavascriptInterface
    fun setLanguage(key: String?, language: String?) {
        if (!onServerPage(key)) return
        activity.runOnUiThread { AppLanguage.choose(activity, language) }
    }

    /** The saved choice, for the connect screen: "auto" or a code. */
    @JavascriptInterface
    fun getLanguage(key: String?): String = if (onAppPage(key)) AppLanguage.saved(activity) else AppLanguage.AUTO

    /** One of `tick`, `thud`, `success`, `warning`; see ui/src/lib/haptics.ts. */
    @JavascriptInterface
    fun haptic(key: String?, kind: String) {
        if (!onAppPage(key)) return
        activity.runOnUiThread { activity.performHaptic(kind) }
    }

    /** Blob/data downloads created by page scripts (exports, generated files). */
    @JavascriptInterface
    fun saveBase64(key: String?, filename: String, mimeType: String, base64: String) {
        if (!onServerPage(key)) return
        executor.execute { activity.reportDownload(Downloads.saveBase64(activity, filename, mimeType, base64)) }
    }

    /*
     * Large blob downloads (a company or project export can be tens of MB)
     * arrive in chunks instead of one string: the whole file as base64 ran the
     * app out of memory. Chunks are written to a cache file as they come, then
     * the file is copied to Downloads. The calls are synchronous, so the
     * page's chunks arrive in order.
     */
    private class PendingDownload(val file: java.io.File, val filename: String, val mimeType: String) {
        var bytes = 0L
    }

    private val pendingDownloads = java.util.concurrent.ConcurrentHashMap<String, PendingDownload>()

    init {
        // Parts a page left (it went away mid-download, or the app was ended): up to 2 GiB each.
        executor.execute { Downloads.sweepParts(java.io.File(activity.cacheDir, "downloads")) }
    }

    /** A new page started: downloads the old one was sending can't finish, and their parts go. */
    fun dropPendingDownloads() {
        for (id in pendingDownloads.keys.toList()) pendingDownloads.remove(id)?.file?.delete()
    }

    @JavascriptInterface
    fun beginDownload(key: String?, filename: String, mimeType: String): String {
        if (!onServerPage(key)) return ""
        val dir = java.io.File(activity.cacheDir, "downloads").apply { mkdirs() }
        val id = UUID.randomUUID().toString()
        val file = java.io.File(dir, "$id.part")
        if (!runCatching { file.createNewFile() }.getOrDefault(false)) return ""
        pendingDownloads[id] = PendingDownload(file, filename, mimeType)
        return id
    }

    @JavascriptInterface
    fun appendDownload(key: String?, id: String, base64: String): Boolean {
        if (!onServerPage(key)) {
            // Its page is gone (or this is another page): the part goes rather than stay behind.
            if (keyOk(key)) pendingDownloads.remove(id)?.file?.delete()
            return false
        }
        val pending = pendingDownloads[id] ?: return false
        val bytes = runCatching { android.util.Base64.decode(base64, android.util.Base64.DEFAULT) }.getOrNull()
        if (bytes == null || pending.bytes + bytes.size > MAX_DOWNLOAD_BYTES) {
            cancelDownload(key, id)
            return false
        }
        val ok = runCatching { java.io.FileOutputStream(pending.file, true).use { it.write(bytes) } }.isSuccess
        if (!ok) {
            cancelDownload(key, id)
            return false
        }
        pending.bytes += bytes.size
        return true
    }

    @JavascriptInterface
    fun finishDownload(key: String?, id: String) {
        if (!onServerPage(key)) {
            if (keyOk(key)) pendingDownloads.remove(id)?.file?.delete()
            return
        }
        val pending = pendingDownloads.remove(id) ?: return
        executor.execute {
            try {
                activity.reportDownload(Downloads.saveFile(activity, pending.filename, pending.mimeType, pending.file))
            } finally {
                pending.file.delete()
            }
        }
    }

    /**
     * The page could not read a file it was saving (one a sandboxed App Studio
     * preview made, at blob:null/...): the person is told it was not saved,
     * instead of nothing happening.
     */
    @JavascriptInterface
    fun downloadFailed(key: String?, filename: String?) {
        if (!keyOk(key)) return
        val name = filename?.replace(Regex("[\\u0000-\\u001f]"), " ")?.trim()?.take(200)?.ifBlank { null } ?: "download"
        activity.reportDownload(Downloads.Result(false, name, false))
    }

    @JavascriptInterface
    fun cancelDownload(key: String?, id: String) {
        if (!keyOk(key)) return
        pendingDownloads.remove(id)?.file?.delete()
    }

    @JavascriptInterface
    fun openConnectScreen(key: String?) {
        if (onAppPage(key)) activity.runOnUiThread { activity.showConnect(null) }
    }

    // ─── Notifications (Automa server pages) ────────────────────────────────

    /**
     * A notification for work that finished while the app was out of sight
     * (an AI reply, a team job). Tapping it opens [path] in the board. Works
     * without Firebase: the page posts it from its own live connection.
     */
    @JavascriptInterface
    fun notify(key: String?, title: String?, body: String?, path: String?, tag: String?) {
        if (!onServerPage(key)) return
        val heading = title?.trim()?.take(120)?.takeIf { it.isNotEmpty() } ?: return
        val target = path?.trim()?.take(500)?.takeIf { MainActivity.isBoardPath(it) }
        val group = tag?.trim()?.take(200)?.takeIf { it.isNotEmpty() }
        // The page's own server: a tap opens it here even after switching servers.
        Push.show(activity, heading, body?.trim()?.take(500)?.takeIf { it.isNotEmpty() }, target, group, config.serverOrigin())
    }

    /** True when a notification would show: permission granted and notifications on for Automa. */
    @JavascriptInterface
    fun canNotify(key: String?): Boolean = onServerPage(key) && Push.canNotify(activity)

    /** Android 13+: asks for the notification permission (Android shows it at most twice, then the setting decides). */
    @JavascriptInterface
    fun requestNotifications(key: String?) {
        if (onServerPage(key)) activity.runOnUiThread { activity.requestNotificationPermission() }
    }

    // ─── Account and push (connect screen and Automa server pages) ─────────

    @JavascriptInterface
    fun getAuthState(key: String?): String = if (onAppPage(key)) googleSignIn.stateJson() else "null"

    @JavascriptInterface
    fun signInWithGoogle(key: String?, callId: String) {
        if (!onAppPage(key)) return resolve(callId, error("Not available on this page"))
        activity.runOnUiThread {
            googleSignIn.signIn { result ->
                result
                    .onSuccess {
                        activity.requestNotificationPermission()
                        resolve(callId, JSONObject(googleSignIn.stateJson()).put("ok", true).toString())
                    }
                    .onFailure { resolve(callId, error(it.message ?: "Google sign-in failed")) }
            }
        }
    }

    @JavascriptInterface
    fun signOut(key: String?) {
        if (onAppPage(key)) activity.runOnUiThread { googleSignIn.signOut() }
    }

    /**
     * A Firebase ID token for the server's "Continue with Google" sign-in,
     * signing in with Google first when needed. Server pages only.
     */
    @JavascriptInterface
    fun firebaseIdToken(key: String?, callId: String) {
        if (!onServerPage(key)) return resolve(callId, error("Not available on this page"))
        // A sign-in token on plain HTTP across the internet can be read on the way.
        val origin = config.serverOrigin() ?: ""
        if (origin.startsWith("http://") && !ServerConfig.looksPrivate(Uri.parse(origin).host ?: "")) {
            return resolve(callId, error("Sign in with Google needs an https:// address for a server outside your network."))
        }
        activity.runOnUiThread {
            activity.confirmGoogleSignInFor(origin) { allowed ->
                if (allowed) handOverIdToken(callId) else resolve(callId, error("Not signed in"))
            }
        }
    }

    /** Hands the page a Firebase ID token, signing in with Google first when needed. Main thread. */
    private fun handOverIdToken(callId: String) {
        val deliver = {
            googleSignIn.idToken { token ->
                resolve(
                    callId,
                    if (token == null) error("Not signed in")
                    else JSONObject().put("ok", true).put("idToken", token).toString(),
                )
            }
        }
        if (googleSignIn.currentUser != null) {
            deliver()
        } else {
            googleSignIn.signIn { result ->
                result.onSuccess { deliver() }.onFailure { resolve(callId, error(it.message ?: "Google sign-in failed")) }
            }
        }
    }

    /** This phone's push token, registered with the server as part of the device record. */
    @JavascriptInterface
    fun pushToken(key: String?): String = if (onServerPage(key)) Push.token(activity) ?: "" else ""

    // ─── Connect screen (bundled page only) ────────────────────────────────

    @JavascriptInterface
    fun getConnectState(key: String?): String {
        if (!onConnectPage(key)) return "null"
        val pending = config.pendingConnect
        return JSONObject()
            .put("serverUrl", config.serverUrl ?: JSONObject.NULL)
            .put("recent", JSONArray(config.recentServers))
            .put("appVersion", BuildConfig.VERSION_NAME)
            .put("buildTime", BuildConfig.BUILD_TIME)
            .put("phoneAddress", ServerConfig.localNetworkAddress() ?: JSONObject.NULL)
            // A connect request another app sent (Termux's launcher): shown, never applied without a tap.
            .put(
                "requested",
                pending?.let {
                    JSONObject()
                        .put("url", it.url)
                        .put("withKey", it.secret != null)
                        // The server this phone already uses: no tap needed, the
                        // page waits for it and opens Automa by itself; unless the
                        // request brings another key than the one the app keeps,
                        // which is taken only with a tap.
                        .put("autoStart", it.url == config.serverUrl && keepsKey(it))
                } ?: JSONObject.NULL,
            )
            .put("waitFor", if (activity.waitingForServer) config.serverUrl ?: JSONObject.NULL else JSONObject.NULL)
            // A connect request just came (automa run / automa link starts Automa as it
            // sends one): the wait leaves starting it to Termux, instead of starting a second one.
            .put("startedByRequest", activity.connectRequestedRecently())
            .toString()
    }

    /** Whether a connect request leaves the key the app keeps for its server as it is. */
    private fun keepsKey(request: ServerConfig.PendingConnect): Boolean {
        val origin = ServerConfig.originOf(Uri.parse(request.url)) ?: return false
        return KeyHandover.keepsKey(request.secret, config.secretFor(origin))
    }

    /**
     * The board found this Automa locked and its own page without the key
     * (see LocalSecretNotice): the app re-applies the keys it holds, and
     * falls back to the connect screen with instructions.
     */
    @JavascriptInterface
    fun appKeyMissing(key: String?) {
        if (onServerPage(key)) activity.runOnUiThread { activity.recoverAppKey() }
    }

    @JavascriptInterface
    fun connect(key: String?, input: String, callId: String) {
        if (!onConnectPage(key)) return resolve(callId, error("Not available on this page"))
        startConnect(input, null, callId)
    }

    /**
     * Connects to Automa on this phone with an app key pasted from Termux
     * (`automa link`), for when the launcher could not hand it over itself.
     */
    @JavascriptInterface
    fun connectWithKey(key: String?, input: String, appKey: String, callId: String) {
        if (!onConnectPage(key)) return resolve(callId, error("Not available on this page"))
        val trimmed = appKey.trim()
        if (trimmed.length < ServerConfig.MIN_SECRET_LENGTH || trimmed.length > ServerConfig.MAX_SECRET_LENGTH) {
            return resolve(callId, error("That app key does not look right. In Termux, run: automa link"))
        }
        startConnect(input, trimmed, callId)
    }

    private fun startConnect(input: String, appKey: String?, callId: String) {
        val url = ServerConfig.normalize(input)
            ?: return resolve(callId, error("Enter an address like 192.168.1.20:3100 or https://automa.example.com"))
        if (appKey != null && !ServerConfig.isLoopback(url)) return resolve(callId, error("An app key is only for Automa running on this phone (127.0.0.1)."))
        executor.execute {
            val (reachedUrl, health) = ServerConfig.probe(input, url)
            if (!health.ok) {
                resolve(callId, healthFailure(reachedUrl, health))
                return@execute
            }
            // A fresh install opens on setup: say so on the success screen.
            val origin = ServerConfig.originOf(Uri.parse(reachedUrl))
            val pending = config.pendingConnect?.takeIf { ServerConfig.originOf(Uri.parse(it.url)) == origin }?.secret
            // A typed key is the only one tried; otherwise the key the app already
            // keeps first, then the one handed over (a server that proves the kept
            // key is the one this phone uses, whatever another app sent).
            val stored = origin?.let(config::secretFor)
            val candidates = KeyHandover.connectCandidates(typed = appKey, kept = stored, handedOver = pending)
            var keyForServer: String? = null
            // An Automa here proved it holds this app's key before: one that now
            // says it needs none is another program on its port, not a server to open.
            if (origin != null && KeyHandover.refuseUnlocked(health.locked, appKey, stored, config.hasProven(origin))) {
                resolve(callId, error(MainActivity.unlockedImpostorMessage(reachedUrl)))
                return@execute
            }
            if (health.locked) {
                // A locked Automa with no key here would show "Connected", then bounce
                // straight back from the board: say what to do before that.
                if (candidates.isEmpty()) {
                    resolve(callId, error(MainActivity.LOCKED_WITHOUT_KEY))
                    return@execute
                }
                // The key goes only to a server that proves it holds it (an
                // older Automa, from before proofs: one that accepts it).
                var unanswered = false
                for (candidate in candidates) {
                    when (config.verifyKey(reachedUrl, candidate)) {
                        ServerConfig.KeyVerdict.WORKS -> keyForServer = candidate
                        // It answered its health check, then not the key check:
                        // still starting, or busy. That says nothing about the
                        // keys, so none is dropped and the wait goes on.
                        ServerConfig.KeyVerdict.UNREACHABLE -> unanswered = true
                        ServerConfig.KeyVerdict.REJECTED -> continue
                    }
                    break
                }
                if (keyForServer == null && unanswered) {
                    resolve(callId, healthFailure(reachedUrl, ServerConfig.HealthResult(ServerConfig.HealthKind.TIMEOUT, "no answer to the key check")))
                    return@execute
                }
                // A handed-over key that doesn't work is not kept: any app can
                // send one, and keeping it would replace the key that works.
                if (pending != null && pending != keyForServer) config.pendingConnect = null
                if (keyForServer == null) {
                    resolve(callId, error(MainActivity.unprovenServerMessage(reachedUrl)))
                    return@execute
                }
            }
            val sessionCookies = runCatching { CookieManager.getInstance().getCookie(reachedUrl) }.getOrNull()
            // This run's token rather than the key itself, from a server that gives one.
            val cookieKey = keyForServer?.let { key -> origin?.let { ServerConfig.cookieValueFor(it, key) } ?: key }
            val companyCount = ServerConfig.companyCount(reachedUrl, cookieKey, sessionCookies)
            resolve(
                callId,
                JSONObject()
                    .put("ok", true)
                    .put("url", reachedUrl)
                    .put("insecure", reachedUrl.startsWith("http://") && !ServerConfig.looksPrivate(Uri.parse(reachedUrl).host ?: ""))
                    .put("version", health.version ?: JSONObject.NULL)
                    .put("locked", health.locked)
                    .put("firstRun", companyCount == 0)
                    // A server with accounts the board is not signed in to yet: its sign-in page comes next.
                    .put("signIn", health.deploymentMode == "authenticated" && companyCount == null)
                    .toString(),
            )
            // The page shows its success screen first (see connect.js showConnected).
            // The key kept is the one the server proved (or the typed one): never a
            // handed-over key that nothing checked (an Automa that needs no key never
            // proves one, and keeping it would replace the key that works).
            activity.runOnUiThread { activity.finishConnect(reachedUrl, keyForServer, MainActivity.CONNECTED_SCREEN_MS) }
        }
    }

    /** Opens Developer options, for USB or Wireless debugging (ADB). Connect screen only. */
    @JavascriptInterface
    fun openDeveloperOptions(key: String?) {
        if (onConnectPage(key)) activity.runOnUiThread { activity.openDeveloperOptions() }
    }

    /** Opens the Wireless debugging screen when the phone has one, else Developer options. */
    @JavascriptInterface
    fun openWirelessDebugging(key: String?) {
        if (onConnectPage(key)) activity.runOnUiThread { activity.openWirelessDebugging() }
    }

    /** Whether Termux (to run Automa on this phone) is installed. Connect screen only. */
    @JavascriptInterface
    fun isTermuxInstalled(key: String?): Boolean = onConnectPage(key) && activity.isTermuxInstalled()

    /** Whether Android already lets this app run commands in Termux. Connect screen only. */
    @JavascriptInterface
    fun termuxRunPermissionGranted(key: String?): Boolean = onConnectPage(key) && activity.hasTermuxRunPermission()

    /**
     * Starts Automa in Termux in the background (asking for the permission the
     * first time). Replies {ok, output}, {ok, pending} or {ok:false, reason, error}.
     * Connect screen only.
     */
    @JavascriptInterface
    fun startAutomaInTermux(key: String?, callId: String) {
        if (!onConnectPage(key)) return resolve(callId, error("Not available on this page"))
        activity.runOnUiThread { activity.startAutomaInTermux { reply -> resolve(callId, reply.toString()) } }
    }

    /**
     * Like [startAutomaInTermux], but asks Termux even after it refused
     * before: the person fixed the setting and tapped "Try again".
     */
    @JavascriptInterface
    fun retryAutomaInTermux(key: String?, callId: String) {
        if (!onConnectPage(key)) return resolve(callId, error("Not available on this page"))
        activity.runOnUiThread { activity.startAutomaInTermux(force = true) { reply -> resolve(callId, reply.toString()) } }
    }

    /**
     * Safe start: `automa restart --safe` in Termux (it stops an Automa that
     * keeps failing and starts it in safe mode: the board opens, while agents,
     * schedules and plugins stay off). Replies like [startAutomaInTermux].
     * Connect screen only.
     */
    @JavascriptInterface
    fun safeStartAutomaInTermux(key: String?, callId: String) {
        if (!onConnectPage(key)) return resolve(callId, error("Not available on this page"))
        // A tap: Termux is asked even if it refused before (the person may have fixed its setting since).
        activity.runOnUiThread { activity.runInTermux(MainActivity.TermuxTask.SAFE_START, force = true) { reply -> resolve(callId, reply.toString()) } }
    }

    /**
     * Runs `automa troubleshoot --start --no-follow` in Termux and replies
     * {ok, output, problems} with its report (or {ok, pending} when it takes
     * too long, or {ok:false, reason, error}). The connect screen, and the board
     * of Automa on this phone (its safe mode banner); never a remote server's
     * board, whose problems this phone's Termux can't see.
     */
    @JavascriptInterface
    fun runTroubleshooter(key: String?, callId: String) {
        val phoneBoard = onServerPage(key) && config.serverUrl?.let { ServerConfig.isLoopback(it) } == true
        if (!onConnectPage(key) && !phoneBoard) return resolve(callId, error("Not available on this page"))
        activity.runOnUiThread { activity.runInTermux(MainActivity.TermuxTask.TROUBLESHOOT, force = true) { reply -> resolve(callId, reply.toString()) } }
    }

    /** Whether the troubleshooter can run from this page (see [runTroubleshooter]). */
    @JavascriptInterface
    fun canTroubleshoot(key: String?): Boolean {
        val phoneBoard = onServerPage(key) && config.serverUrl?.let { ServerConfig.isLoopback(it) } == true
        return (onConnectPage(key) || phoneBoard) && activity.isTermuxInstalled()
    }

    /**
     * What is really there in Termux (`automa status --app`): replies {ok,
     * output} with `state=ready|starting|waiting|stopped` (and `age=<seconds>`),
     * {ok, pending} when Termux did not answer, or {ok:false, reason, error}.
     * Connect screen only, and only asked once the permission is there.
     */
    @JavascriptInterface
    fun automaStatusInTermux(key: String?, callId: String) {
        if (!onConnectPage(key)) return resolve(callId, error("Not available on this page"))
        activity.runOnUiThread {
            // Asking would put Android's permission question; the page asks only once it is there.
            if (!activity.hasTermuxRunPermission()) return@runOnUiThread resolve(callId, error("Not available on this page"))
            activity.runInTermux(MainActivity.TermuxTask.STATUS) { reply -> resolve(callId, reply.toString()) }
        }
    }

    /** Whether Android may stop Termux in the background to save battery. Connect screen only. */
    @JavascriptInterface
    fun termuxBatteryRestricted(key: String?): Boolean = onConnectPage(key) && activity.termuxBatteryRestricted()

    /** Asks Android to leave Termux running in the background (its own question, then Termux's page in Settings). */
    @JavascriptInterface
    fun allowTermuxInBackground(key: String?) {
        if (onConnectPage(key)) activity.runOnUiThread { activity.allowTermuxInBackground() }
    }

    /** Opens Termux, or its download page when it is not installed. Connect screen only. */
    @JavascriptInterface
    fun openTermux(key: String?) {
        if (onConnectPage(key)) activity.runOnUiThread { activity.openTermux() }
    }

    /** Whether this build carries the server that Termux installs ("Run Automa on this phone"). */
    @JavascriptInterface
    fun hasServerBundle(key: String?): Boolean = onConnectPage(key) && activity.hasServerBundle()

    /**
     * Hands the bundled server to Termux, which saves it as
     * ~/downloads/automa-server.tar.xz. Replies {ok} or {ok:false, error}. Connect screen only.
     */
    @JavascriptInterface
    fun sendServerToTermux(key: String?, callId: String) {
        if (!onConnectPage(key)) return resolve(callId, error("Not available on this page"))
        activity.sendServerToTermux { result ->
            resolve(
                callId,
                result.fold(
                    onSuccess = { JSONObject().put("ok", true).toString() },
                    onFailure = { error(it.message ?: "Could not send the setup to Termux") },
                ),
            )
        }
    }

    /** Copies text (setup commands) to the clipboard. Connect screen only. */
    @JavascriptInterface
    fun copyText(key: String?, text: String) {
        if (onConnectPage(key) && text.length <= 4096) activity.runOnUiThread { activity.copyToClipboard(text) }
    }

    @JavascriptInterface
    fun forgetServer(key: String?, url: String) {
        if (onConnectPage(key)) activity.runOnUiThread { activity.forgetServer(url) }
    }

    /** Drops a connect request another app sent, without connecting. Connect screen only. */
    @JavascriptInterface
    fun dismissRequested(key: String?) {
        if (onConnectPage(key)) config.pendingConnect = null
    }

    @JavascriptInterface
    fun retry(key: String?) {
        if (onConnectPage(key)) activity.runOnUiThread { activity.loadServer() }
    }

    // ─── Local file serving for the page ───────────────────────────────────

    fun intercept(uri: Uri): WebResourceResponse? {
        val path = uri.path ?: return null
        if (!path.startsWith(NATIVE_PREFIX) || !config.isServerUrl(uri)) return null
        val parts = path.removePrefix(NATIVE_PREFIX).trim('/').split('/')
        if (parts.size < 2 || parts[1] != token) return notFound()
        return when (parts[0]) {
            "shared" -> {
                if (!folderOnThisServer()) return notFound()
                val relative = uri.getQueryParameter("path") ?: return notFound()
                val (stream, type) = sharedFolder.open(relative) ?: return notFound()
                WebResourceResponse(type ?: "application/octet-stream", null, 200, "OK", noStore(), stream)
            }
            "incoming" -> {
                val item = parts.getOrNull(2)?.let(incoming::find) ?: return notFound()
                // The cached copy can be gone (Android clears caches); WebView rethrows
                // anything thrown here on the main thread, which ends the app.
                val stream = runCatching { FileInputStream(item.file) }.getOrNull() ?: return notFound()
                WebResourceResponse(item.contentType ?: "application/octet-stream", null, 200, "OK", noStore(), stream)
            }
            "appicon" -> {
                val png = parts.getOrNull(2)?.let { installedApps.iconPng(Uri.decode(it)) } ?: return notFound()
                WebResourceResponse("image/png", null, 200, "OK", noStore(), ByteArrayInputStream(png))
            }
            "apk" -> {
                val file = parts.getOrNull(2)?.let { installedApps.baseApk(Uri.decode(it)) } ?: return notFound()
                // Updated or uninstalled since the check: a 404, not a throw.
                val stream = runCatching { FileInputStream(file) }.getOrNull() ?: return notFound()
                val headers = noStore() + ("Content-Length" to file.length().toString())
                WebResourceResponse("application/vnd.android.package-archive", null, 200, "OK", headers, stream)
            }
            else -> notFound()
        }
    }

    private fun noStore() = mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff")

    private fun notFound() = WebResourceResponse("text/plain", "utf-8", 404, "Not Found", noStore(), ByteArrayInputStream(ByteArray(0)))

    companion object {
        /** Under /api so the page's service worker never caches or rewrites it. */
        const val NATIVE_PREFIX = "/api/__automa_native__"
    }
}
