package id.codingsachet.mobile.runtime

import java.io.File
import java.security.MessageDigest

/** Validate before publishing: a killed extraction must never become an installed engine. */
internal fun validateEngineBinary(file: File, target: String, sha256: String? = null, size: Long? = null) {
    require(file.isFile && file.length() >= 64) { "Binary OpenCode kosong atau tidak lengkap" }
    if (size != null) require(file.length() == size) { "Ukuran binary OpenCode tidak cocok" }
    val header = ByteArray(20)
    java.io.DataInputStream(file.inputStream()).use { it.readFully(header) }
    val machine = (header[18].toInt() and 255) or ((header[19].toInt() and 255) shl 8)
    val expectedMachine = when (target) {
        "linux-arm64" -> 183
        "linux-x64" -> 62
        else -> error("Target OpenCode tidak didukung: $target")
    }
    require(header.take(6) == listOf(127, 69, 76, 70, 2, 1).map { it.toByte() } &&
        machine == expectedMachine) { "Arsitektur binary OpenCode tidak cocok" }
    if (sha256 != null) require(engineSha256(file) == sha256) { "Checksum binary OpenCode tidak cocok" }
}

internal fun engineSha256(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    file.inputStream().use { input ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
            val n = input.read(buffer)
            if (n < 0) break
            digest.update(buffer, 0, n)
        }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
}

internal fun publishEngineBinary(source: File, dest: File, target: String) {
    dest.parentFile?.mkdirs()
    val tmp = File(dest.parentFile, dest.name + ".tmp")
    try {
        source.copyTo(tmp, overwrite = true)
        validateEngineBinary(tmp, target)
        check(tmp.setExecutable(true, false)) { "Tidak bisa mengaktifkan binary OpenCode" }
        check(tmp.renameTo(dest)) { "Tidak bisa memasang binary OpenCode secara atomik" }
    } finally { tmp.delete() }
}
