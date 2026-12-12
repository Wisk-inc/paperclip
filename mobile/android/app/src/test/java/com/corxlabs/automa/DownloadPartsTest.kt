package com.corxlabs.automa

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import java.nio.file.Files

/** Parts of page downloads left behind (up to 2 GiB each) are swept away; nothing else is. */
class DownloadPartsTest {
    @Test
    fun sweepsOnlyTheParts() {
        val dir = Files.createTempDirectory("downloads").toFile()
        File(dir, "a.part").writeText("half of a file")
        File(dir, "b.part").writeText("another")
        File(dir, "keep.txt").writeText("not a part")
        assertEquals(2, Downloads.sweepParts(dir))
        assertEquals(listOf("keep.txt"), dir.list()!!.toList())
        // No folder yet: nothing to do.
        assertEquals(0, Downloads.sweepParts(File(dir, "missing")))
    }
}
