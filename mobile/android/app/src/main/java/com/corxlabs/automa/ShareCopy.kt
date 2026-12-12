package com.corxlabs.automa

import java.io.File
import java.io.IOException
import java.io.InputStream

/** The parts of [IncomingShares] that need no Android: copying one file in, and the record of shares imported. */
object ShareCopy {
    /**
     * Copies [input] to `<dir>/<id>`, through `<id>.part`: the queue's name
     * appears only once the copy is whole (one cut short is never offered,
     * and the next start sweeps the part away). More than [maxBytes] (a share
     * that never ends) stops the copy. Returns the file, or null.
     */
    fun copyInto(input: InputStream, dir: File, id: String, maxBytes: Long): File? {
        val partial = File(dir, "$id.part")
        val target = File(dir, id)
        val copied = runCatching {
            partial.outputStream().use { output ->
                val buffer = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    total += read
                    if (total > maxBytes) throw IOException("Shared file is larger than the limit")
                    output.write(buffer, 0, read)
                }
            }
            partial.renameTo(target)
        }.getOrDefault(false)
        if (!copied) {
            partial.delete()
            target.delete()
            return null
        }
        return target
    }

    /** The last [keep] shares imported, by fingerprint (hex), one per line in [file]. */
    class Imported(private val file: File, private val keep: Int) {
        fun contains(mark: String): Boolean = mark in read()

        fun remember(mark: String) {
            val kept = (read().filter { it != mark } + mark).takeLast(keep)
            runCatching { file.writeText(kept.joinToString("\n", postfix = "\n")) }
        }

        private fun read(): List<String> = runCatching {
            file.readLines().map { it.trim() }.filter { it.isNotEmpty() }
        }.getOrDefault(emptyList())
    }
}
