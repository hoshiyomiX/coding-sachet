package id.codingsachet.mobile.runtime

import java.io.File
import org.junit.Assert.*
import org.junit.Test

class EngineBundleTest {
    private fun elf(machine: Int) = ByteArray(64).apply {
        byteArrayOf(127, 69, 76, 70, 2, 1).copyInto(this)
        this[18] = machine.toByte()
        this[19] = (machine shr 8).toByte()
    }

    @Test fun rejectsWrongArchitectureAndTampering() {
        val file = File.createTempFile("engine-bundle", ".elf")
        try {
            file.writeBytes(elf(183))
            val digest = engineSha256(file)
            validateEngineBinary(file, "linux-arm64", digest, 64)
            assertThrows(IllegalArgumentException::class.java) { validateEngineBinary(file, "linux-x64") }
            file.appendBytes(byteArrayOf(1))
            assertThrows(IllegalArgumentException::class.java) { validateEngineBinary(file, "linux-arm64", digest) }
        } finally { file.delete() }
    }

    @Test fun failedPublicationPreservesInstalledEngine() {
        val dir = java.nio.file.Files.createTempDirectory("engine-publish").toFile()
        try {
            val installed = File(dir, "opencode").apply { writeBytes(elf(183)) }
            val original = installed.readBytes()
            val bad = File(dir, "bad").apply { writeBytes(elf(62)) }
            assertThrows(IllegalArgumentException::class.java) { publishEngineBinary(bad, installed, "linux-arm64") }
            assertArrayEquals(original, installed.readBytes())
            assertFalse(File(dir, "opencode.tmp").exists())
        } finally { dir.deleteRecursively() }
    }
}
