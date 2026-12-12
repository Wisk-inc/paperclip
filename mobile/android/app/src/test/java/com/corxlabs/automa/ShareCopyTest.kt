package com.corxlabs.automa

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.InputStream
import java.nio.file.Files

class ShareCopyTest {
    private fun folder(): File = Files.createTempDirectory("shares").toFile()

    @Test
    fun aWholeCopyTakesTheQueuesNameAndLeavesNoPart() {
        val dir = folder()
        val copied = ShareCopy.copyInto("hello".byteInputStream(), dir, "one", maxBytes = 1024)
        assertNotNull(copied)
        assertEquals("hello", copied!!.readText())
        assertEquals(listOf("one"), dir.list()!!.sorted())
    }

    @Test
    fun aShareThatNeverEndsStopsAtTheLimitAndLeavesNothing() {
        val dir = folder()
        val endless = object : InputStream() {
            override fun read(): Int = 'x'.code
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                b.fill('x'.code.toByte(), off, off + len)
                return len
            }
        }
        assertNull(ShareCopy.copyInto(endless, dir, "endless", maxBytes = 1_000_000))
        assertEquals(emptyList<String>(), dir.list()!!.toList())
    }

    @Test
    fun aCopyThatFailsHalfwayLeavesNothing() {
        val dir = folder()
        val broken = object : InputStream() {
            var sent = 0
            override fun read(): Int = if (sent++ < 10) 'x'.code else throw java.io.IOException("the sending app went away")
        }
        assertNull(ShareCopy.copyInto(broken, dir, "broken", maxBytes = 1024))
        assertEquals(emptyList<String>(), dir.list()!!.toList())
    }

    @Test
    fun theRecordOfImportedSharesKeepsTheLastOnes() {
        val file = File(folder(), "imported.txt")
        val imported = ShareCopy.Imported(file, keep = 3)
        assertFalse(imported.contains("a"))
        listOf("a", "b", "c", "d").forEach(imported::remember)
        // Read back as after Android ended the app: a fresh record from the same file.
        val again = ShareCopy.Imported(file, keep = 3)
        assertFalse(again.contains("a"))
        assertTrue(again.contains("b") && again.contains("c") && again.contains("d"))
        // Remembering one again makes it the newest, not a second entry.
        again.remember("b")
        again.remember("e")
        assertTrue(again.contains("b"))
        assertFalse(again.contains("c"))
    }
}
