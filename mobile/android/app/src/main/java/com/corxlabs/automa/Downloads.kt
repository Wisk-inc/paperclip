package com.corxlabs.automa

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.CookieManager
import android.webkit.URLUtil
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL

/**
 * Saves files the page downloads (task attachments, device files, exports)
 * into Downloads/Automa. Requests carry the WebView session cookie, so
 * signed-in downloads work exactly as in the page.
 */
object Downloads {
    data class Result(val ok: Boolean, val filename: String, val publicFolder: Boolean)

    private const val MAX_REDIRECTS = 5

    fun filenameFor(url: String, contentDisposition: String?, mimeType: String?): String {
        // Prefer RFC 6266 filename*=UTF-8''… (Automa sends it for non-ASCII names).
        // Percent-decoding only: "+" is a plus in these names, not a space.
        contentDisposition?.let { header ->
            Regex("filename\\*\\s*=\\s*UTF-8''([^;]+)", RegexOption.IGNORE_CASE).find(header)?.let { match ->
                return clean(Uri.decode(match.groupValues[1].trim('"')))
            }
            Regex("filename\\s*=\\s*\"?([^\";]+)\"?", RegexOption.IGNORE_CASE).find(header)?.let { match ->
                return clean(match.groupValues[1])
            }
        }
        return clean(URLUtil.guessFileName(url, contentDisposition, mimeType))
    }

    private fun clean(name: String) = name.replace(Regex("[\\\\/:*?\"<>|\\u0000-\\u001f]"), "_").trim().take(200).ifBlank { "download" }

    /**
     * HTTP(S) download with the page's cookies, sent only to [cookieOrigin]
     * (the server's own address). Call off the main thread.
     */
    fun fetch(context: Context, url: String, userAgent: String?, contentDisposition: String?, mimeType: String?, cookieOrigin: String?): Result {
        var filename = filenameFor(url, contentDisposition, mimeType)
        return try {
            val connection = connect(URL(url), userAgent, cookieOrigin)
            if (connection.responseCode !in 200..299) {
                connection.disconnect()
                return Result(false, filename, false)
            }
            connection.getHeaderField("Content-Disposition")?.let { filename = filenameFor(url, it, mimeType) }
            val type = connection.contentType?.substringBefore(';') ?: mimeType ?: "application/octet-stream"
            val result = connection.inputStream.use { input -> save(context, filename, type, input) }
            connection.disconnect()
            result
        } catch (error: Exception) {
            Result(false, filename, false)
        }
    }

    /**
     * Follows redirects itself so every hop carries only its own cookies:
     * HttpURLConnection re-sends a hand-set Cookie header to wherever a
     * redirect points, and a Studio preview's app can answer a download with
     * a redirect to any site, which must never get this server's session or
     * app key.
     */
    private fun connect(start: URL, userAgent: String?, cookieOrigin: String?): HttpURLConnection {
        var target = start
        repeat(MAX_REDIRECTS + 1) {
            val connection = target.openConnection() as HttpURLConnection
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 17250
            connection.readTimeout = 71000
            // Cookies ignore ports: the WebView's for 127.0.0.1 (the app's token
            // among them) would also go to a redirect to 127.0.0.1:5173, a Studio
            // preview's app. Only a hop to the server's own address gets them.
            if (sendsCookies(target.toString(), cookieOrigin)) {
                CookieManager.getInstance().getCookie(target.toString())?.let { connection.setRequestProperty("Cookie", it) }
            }
            userAgent?.let { connection.setRequestProperty("User-Agent", it) }
            val code = connection.responseCode
            val location = connection.getHeaderField("Location")
            if (code !in 300..399 || location == null) return connection
            connection.disconnect()
            target = URL(target, location)
            if (target.protocol != "http" && target.protocol != "https") throw IOException("Redirect to ${target.protocol} refused")
        }
        throw IOException("Too many redirects")
    }

    /** Deletes the parts of page downloads left in [dir] (see AutomaBridge.beginDownload). */
    fun sweepParts(dir: java.io.File): Int {
        var gone = 0
        dir.listFiles()?.forEach { file -> if (file.isFile && file.name.endsWith(".part") && file.delete()) gone += 1 }
        return gone
    }

    /**
     * Whether a request to [url] carries the WebView's cookies: only to the
     * server's own address (scheme, host and port, a default port left out as
     * in [ServerConfig.originOf]).
     */
    fun sendsCookies(url: String, cookieOrigin: String?): Boolean {
        if (cookieOrigin == null) return false
        val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase() ?: return false
        val host = uri.host?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        val defaultPort = if (scheme == "https") 443 else 80
        val port = if (uri.port == -1 || uri.port == defaultPort) "" else ":${uri.port}"
        return "$scheme://$host$port" == cookieOrigin
    }

    fun saveBase64(context: Context, filename: String, mimeType: String?, base64: String): Result {
        val bytes = runCatching { Base64.decode(base64, Base64.DEFAULT) }.getOrNull()
            ?: return Result(false, filename, false)
        return save(context, clean(filename), mimeType ?: "application/octet-stream", bytes.inputStream())
    }

    /** Copies a finished file (a chunked page download) into Downloads. */
    fun saveFile(context: Context, filename: String, mimeType: String?, file: File): Result =
        runCatching { file.inputStream().use { save(context, clean(filename), mimeType ?: "application/octet-stream", it) } }
            .getOrDefault(Result(false, filename, false))

    fun saveDataUrl(context: Context, dataUrl: String, filename: String): Result {
        val header = dataUrl.substringBefore(',')
        val payload = dataUrl.substringAfter(',', "")
        val mime = header.removePrefix("data:").substringBefore(';').ifBlank { "application/octet-stream" }
        // Percent-decoding only: a stray "%" stays as is instead of throwing, and "+" stays a plus.
        return if (header.endsWith(";base64")) saveBase64(context, filename, mime, payload)
        else save(context, clean(filename), mime, Uri.decode(payload).byteInputStream())
    }

    /**
     * Never throws: callers run on worker threads, where an exception ends the
     * app. MediaStore refuses some inserts (a full disk, or a name already
     * saved 32 times over); that is a failed download.
     */
    private fun save(context: Context, filename: String, mimeType: String, input: InputStream): Result = try {
        saveOrThrow(context, filename, mimeType, input)
    } catch (error: Exception) {
        Result(false, filename, Build.VERSION.SDK_INT >= 29)
    }

    private fun saveOrThrow(context: Context, filename: String, mimeType: String, input: InputStream): Result {
        return if (Build.VERSION.SDK_INT >= 29) {
            val resolver = context.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, filename)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Automa")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val item = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: return Result(false, filename, true)
            val ok = runCatching {
                resolver.openOutputStream(item)?.use { output -> copy(input, output) } != null
            }.getOrDefault(false)
            if (ok) {
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(item, values, null, null)
            } else {
                resolver.delete(item, null, null)
            }
            Result(ok, filename, true)
        } else {
            // Android 8–9: app-specific Downloads needs no storage permission.
            val dir = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: context.filesDir
            val target = uniqueFile(dir, filename)
            val ok = runCatching { target.outputStream().use { copy(input, it) }; true }.getOrDefault(false)
            Result(ok, target.name, false)
        }
    }

    private fun uniqueFile(dir: File, filename: String): File {
        var candidate = File(dir, filename)
        var counter = 1
        val base = filename.substringBeforeLast('.', filename)
        val ext = filename.substringAfterLast('.', "").let { if (it.isEmpty() || it == filename) "" else ".$it" }
        while (candidate.exists()) candidate = File(dir, "$base (${counter++})$ext")
        return candidate
    }

    private fun copy(input: InputStream, output: OutputStream) {
        input.copyTo(output, 64 * 1024)
    }
}
