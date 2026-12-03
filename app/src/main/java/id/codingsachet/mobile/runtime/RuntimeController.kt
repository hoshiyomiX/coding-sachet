package id.codingsachet.mobile.runtime

import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkRequest
import androidx.core.content.ContextCompat
import id.codingsachet.mobile.BuildConfig
import id.codingsachet.mobile.Logx
import id.codingsachet.mobile.api.AgentApi
import id.codingsachet.mobile.data.Prefs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.File
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long

/** Lifecycle of the local agent server: install → start → supervise → restart. */
sealed class RuntimeState {
    data object NotInstalled : RuntimeState()
    data class Installing(val step: String, val progress: Float?, val detail: String = "") : RuntimeState()
    data class InstallFailed(val message: String) : RuntimeState()
    data object Stopped : RuntimeState()
    data object Starting : RuntimeState()
    data class Running(val version: String) : RuntimeState()
    data class Crashed(val message: String) : RuntimeState()
}

/**
 * Installs the Ubuntu rootfs + Node.js + agent server, then keeps
 * `node /opt/sachet/server.js` alive inside proot.
 */
class RuntimeController(
    private val app: Application,
    val paths: RuntimePaths,
    private val prefs: Prefs,
    private val api: AgentApi,
) {
    companion object {
        // The environment ships inside the APK (assets/env), prepared by CI
        // with ultra compression (xz). Nothing is downloaded at first run.
        // Asset names are arch-neutral: each CI build pass fills them with the
        // matching rootfs/node for its ABI (arm64-v8a, armeabi-v7a, x86_64).
        const val ROOTFS_ASSET = "env/ubuntu-rootfs.tar.xz"
        const val NODE_ASSET = "env/node-runtime.tar.xz"

        const val NODE_GUEST = "/usr/local/bin/node"
        const val SERVER_JS_GUEST = "/opt/sachet/server.js"
        // Engine utama (opencode): DUA ENTITAS engine setara (owner order
        // 2026-11-29) — 2.4.2 dan 1.19.6, masing-masing biner sendiri di
        // dalam tree (assets/opencode/<target>/<versi>/opencode). Pengguna
        // bisa mengganti biner custom langsung dari direktori itu (taruh
        // file `opencode` menggantikan yang ada — chmod +x dilakukan app).
        // Pemilihan engine: env SACHET_OC_VERSION (default OC_VERSION_DEFAULT).
        // Deteksi versi NYATA via `--version` (detectOcVersion).
        val OC_VERSIONS = listOf("2.4.2", "1.19.6")
        val OC_VERSION_DEFAULT = "2.4.2"
        val OC_VERSION = OC_VERSION_DEFAULT
        val OC_GUEST_DIR = "/opt/sachet/opencode"
        val OC_GUEST_BIN = "/opt/sachet/opencode/bin/opencode"
        val OC_CONFIG_GUEST_DIR = "/opt/sachet/opencode/config"
        // EVERY file the server requires at boot must be listed here: the
        // updater only copies these into the rootfs. T-ML11 incident: net.js
        // shipped inside the APK but was missing from this list, so the
        // 1.0.6 update crashed the server with MODULE_NOT_FOUND.
        val SERVER_FILES = listOf("config.js", "tools.js", "server.js", "net.js", "ratelimit.js", "log.js", "verify.js", "oc-bridge.js")

        // The pinned Node builds need libatomic.so.1, which the minimal
        // ubuntu-base rootfs does not ship (verified per-arch via readelf
        // against the extracted rootfs: every other NEEDED library is already
        // present). The per-arch library travels inside the APK and is copied
        // into the rootfs under its guest multiarch directory.
        private val GUEST_LIB_DIR = "/usr/lib/${BuildConfig.GUEST_TRIPLET}"
        private val RUNTIME_LIBS = listOf("libatomic.so.1")

        // Common su binary locations (file-existence only — never exec su
        // just to probe: that would pop the superuser grant dialog).
        private val SU_PATHS = listOf(
            "/system/bin/su", "/system/xbin/su", "/sbin/su", "/system/sbin/su",
            "/vendor/bin/su", "/su/bin/su", "/system/app/Superuser.apk",
        )
    }

    val state = MutableStateFlow<RuntimeState>(
        if (prefs.runtimeReady && paths.nodeBin.exists()) RuntimeState.Stopped else RuntimeState.NotInstalled
    )
    val log = MutableStateFlow<List<String>>(emptyList())

    private var process: Process? = null
    @Volatile private var stopRequested = false
    @Volatile private var installing = false
    @Volatile var userStopped = false
    // Set when the server's stdout shows proot reporting a child killed by a
    // signal ("proot info: vpid 1: terminated with signal 9", T-ML30 field
    // evidence). proot then exits 0 — without this flag the log line "Server
    // keluar (kode 0)" reads as a normal stop and misleads the diagnosis
    // (T-ML31 P1-5).
    @Volatile private var sawSignalKill = false

    // ---- VPN-aware DNS push ----
    // The guest resolves gateway hostnames with its own resolv.conf; public
    // resolvers are unreachable through many VPNs, which surfaced as
    // "Koneksi ke gateway gagal: fetch failed". The Android system's DNS
    // list (VPN-aware) is pushed to the server, which rewrites resolv.conf.
    private val dnsScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var netCallback: ConnectivityManager.NetworkCallback? = null
    @Volatile private var lastDnsPush = 0L

    fun logLine(s: String) {
        Logx.raw(s)
        log.update { (it + s).takeLast(500) }
    }

    // ---------------------------------------------------------------- root

    /** A su binary is present (rooted phone or Magisk). */
    fun hasSu(): Boolean = SU_PATHS.any { File(it).exists() }

    /** Root mode is requested AND possible. */
    fun rootMode(): Boolean = prefs.rootAccess && hasSu()

    // ---------------------------------------------------------------- install

    suspend fun install() = withContext(Dispatchers.IO) {
        if (installing) return@withContext
        installing = true
        try {
            step("Bersiap", null)
            paths.libDir.mkdirs()
            File(paths.nativeDir, "libtalloc.so").copyTo(File(paths.libDir, "libtalloc.so.2"), overwrite = true)

            if (!paths.rootfsReady) {
                step("Membongkar Ubuntu 24.04 (dari APK)", 0f)
                paths.rootfs.deleteRecursively()
                val r = extractAsset(ROOTFS_ASSET, paths.rootfs) { d, t ->
                    step("Membongkar Ubuntu 24.04", frac(d, t), mb(d, t))
                }
                logLine("rootfs: ${r.files} file (${r.skipped} dilewati)")
                configureRootfs()
            }

            if (!paths.nodeBin.exists()) installNode()

            writeServerFiles()
            ensureRuntimeLibs()
            installOpencode()
            ensureGitBaseline()
            smokeTest()

            prefs.runtimeReady = true
            state.value = RuntimeState.Stopped
            Logx.i("rt", "instalasi runtime selesai (rootfs + node ${BuildConfig.NODE_VERSION} + ${SERVER_FILES.size} file server)")
        } catch (e: Throwable) {
            logLine("Instalasi gagal: ${e.message}")
            Logx.e("rt", "instalasi runtime gagal", e)
            state.value = RuntimeState.InstallFailed(e.message ?: e.javaClass.simpleName)
        } finally {
            installing = false
        }
    }

    /** Stream an env archive out of the APK assets and extract it. */
    private fun extractAsset(
        name: String,
        dest: File,
        onProgress: (Long, Long) -> Unit,
    ): TarExtract.Result {
        val len = runCatching { app.assets.openFd(name).use { it.length } }.getOrDefault(-1L)
        return app.assets.open(name).use { input ->
            TarExtract.extractStream(input, len, dest, onProgress)
        }
    }

    private fun installNode() {
        step("Memasang Node.js ${BuildConfig.NODE_VERSION} (dari APK)", 0f)
        val staging = File(paths.tmp, "node-extract")
        staging.deleteRecursively()
        extractAsset(NODE_ASSET, staging) { d, t -> step("Memasang Node.js ${BuildConfig.NODE_VERSION}", frac(d, t), mb(d, t)) }
        // The tarball contains one top directory (node-vX…-linux-<arch>/);
        // its children become /usr/local/*.
        val top = staging.listFiles()?.firstOrNull { it.isDirectory }
            ?: error("Arsip Node tidak berisi direktori")
        val local = File(paths.rootfs, "usr/local")
        local.mkdirs()
        top.listFiles()?.forEach { entry ->
            val dest = File(local, entry.name)
            if (dest.exists()) dest.deleteRecursively()
            entry.copyRecursively(dest)
        }
        // Ensure the binary is executable.
        File(local, "bin/node").setExecutable(true, false)
        staging.deleteRecursively()
        logLine("Node.js ${BuildConfig.NODE_VERSION} terpasang")
    }

    /** Copy the agent-server JS from assets into the rootfs. */
    private fun writeServerFiles() {
        step("Memasang agent server", null)
        paths.serverDir.mkdirs()
        for (name in SERVER_FILES) {
            val text = app.assets.open("server/$name").bufferedReader().readText()
            File(paths.serverDir, name).writeText(text)
        }
        // The MODULE_NOT_FOUND class of failure must never ship silently
        // again: verify what the boot will actually require on disk.
        val missing = SERVER_FILES.filterNot { File(paths.serverDir, it).length() > 0L }
        if (missing.isNotEmpty()) logLine("PERINGATAN file server kosong: ${missing.joinToString()}")
        prefs.serverFilesVersion = BuildConfig.VERSION_CODE
    }

    /** Rewrite the JS files when the app was updated. Heals missing files
     *  even when the version matches (a file deleted or never written). */
    private suspend fun ensureServerFilesCurrent() {
        val missing = SERVER_FILES.filterNot { File(paths.serverDir, it).exists() }
        if (prefs.serverFilesVersion != BuildConfig.VERSION_CODE || missing.isNotEmpty()) {
            if (missing.isNotEmpty()) logLine("File server hilang, menulis ulang: ${missing.joinToString()}")
            writeServerFiles()
            // Heal rootfses created by older app versions (e.g. 1.0.6 without libatomic).
            ensureRuntimeLibs()
        }
        // Engine OpenCode ikut di-heal tiap boot (murah, idempoten).
        ensureOpencode()
        // T-ML59: heal baseline git setiap boot (murah, idempoten) — rootfs
        // lama yang dibuat sebelum fix ini tetap dapat safe.directory.
        runCatching { ensureGitBaseline() }
            .onFailure { logLine("Gagal memasang baseline git: ${it.message}") }
    }

    /**
     * T-ML59: file di /sdcard selalu milik uid aplikasi, sedangkan git di
     * dalam proot berjalan sebagai root → `fatal: detected dubious ownership`
     * di SETIAP repo baru. Tulis baseline safe.directory ke /etc/gitconfig +
     * /root/.gitconfig (lihat [GitSetup]); isi config pengguna dipertahankan.
     */
    private fun ensureGitBaseline() {
        for (guest in listOf(GitSetup.SYSTEM_CONFIG_GUEST, GitSetup.GLOBAL_CONFIG_GUEST)) {
            val f = paths.host(guest)
            val current = if (f.isFile) f.readText() else null
            if (GitSetup.isConfigured(current)) continue
            f.parentFile?.mkdirs()
            f.delete()
            f.writeText(GitSetup.merge(current))
        }
    }

    /** Versi engine yang dipilih untuk sesi ini (env SACHET_OC_VERSION,
     *  default 2.4.2). KEDUA engine (2.4.2 & 1.19.6) adalah entitas setara —
     *  dipilih eksplisit, bukan fallback otomatis. */
    private fun ocVersion(): String {
        val v = System.getenv("SACHET_OC_VERSION")?.trim()
        return if (v != null && OC_VERSIONS.contains(v)) v else OC_VERSION_DEFAULT
    }

    /** Target opencode untuk ABI build ini, atau null bila tidak tersedia
     *  (opencode resmi hanya linux-arm64 / linux-x64; armhf tidak ada). */
    private fun opencodeTarget(): String? = when (BuildConfig.GUEST_TRIPLET) {
        "x86_64-linux-gnu" -> "linux-x64"
        "aarch64-linux-gnu" -> "linux-arm64"
        else -> null
    }

    /** Path biner opencode DI DALAM TREE untuk versi+ABI ini:
     *  assets/opencode/<target>/<versi>/opencode (biner tunggal, bisa
     *  diganti manual oleh pengguna dari direktori). */
    private fun ocTreeBin(target: String, ver: String): String = "opencode/$target/$ver/opencode"

    /** Nama aset biner opencode yang benar-benar ada di APK.
     *  1) tree langsung (assets/opencode/<target>/<versi>/opencode) — format
     *     yang dipakai saat ini (bisa diganti custom dari direktori);
     *  2) arsip lama (assets/opencode/opencode-<target>-<versi>.(xz|gz)) —
     *     kompatibilitas artefak vendor lama. */
    private fun opencodeAsset(target: String, ver: String): String? {
        val tree = ocTreeBin(target, ver)
        if (runCatching { app.assets.open(tree).use { it.read() >= 0 } }.getOrDefault(false)) return tree
        for (ext in listOf("tgz", "xz", "gz")) {
            val name = "opencode/opencode-$target-$ver.$ext"
            if (runCatching { app.assets.open(name).use { it.read() >= 0 } }.getOrDefault(false)) return name
        }
        return null
    }

    /** Seed biner dari APK ke tree guest bila belum ada — inilah yang membuat
     *  pengguna bisa mengganti biner custom: setelah seed pertama, file di
     *  `<tree>/<target>/<versi>/opencode` TIDAK ditimpa lagi (best-effort,
     *  idempoten). */
    private fun seedOcTree(target: String, ver: String, bin: File): Boolean {
        val treeRel = ocTreeBin(target, ver)
        if (bin.isFile) {
            validateEngineBinary(bin, target)
            return true
        }
        val asset = opencodeAsset(target, ver) ?: return false
        return runCatching {
            val staging = File(paths.tmp, "oc-seed-$target-$ver")
            staging.deleteRecursively()
            staging.mkdirs()
            val candidate = File(staging, "candidate")
            if (asset == treeRel) {
                app.assets.open(asset).use { input -> candidate.outputStream().use { input.copyTo(it) } }
            } else {
                val archive = File(staging, "engine.gz")
                app.assets.open(asset).use { input -> archive.outputStream().use { input.copyTo(it) } }
                val manifestName = "opencode/manifest-$target-$ver.json"
                val manifestText = try {
                    app.assets.open(manifestName).bufferedReader().use { it.readText() }
                } catch (_: java.io.FileNotFoundException) { null } // legacy archives have no manifest
                val manifest = manifestText?.let { Json.parseToJsonElement(it).jsonObject }
                if (manifest != null) {
                    check(manifest["version"]?.jsonPrimitive?.content == ver && manifest["target"]?.jsonPrimitive?.content == target)
                    check(engineSha256(archive) == manifest["archiveSha256"]?.jsonPrimitive?.content) { "Checksum arsip OpenCode tidak cocok" }
                }
                val unpacked = File(staging, "unpacked")
                archive.inputStream().use { TarExtract.extractStream(it, archive.length(), unpacked) { _, _ -> } }
                val extracted = unpacked.walkTopDown().firstOrNull { it.isFile && it.name == "opencode" }
                    ?: error("arsip tanpa biner opencode")
                validateEngineBinary(extracted, target, manifest?.get("binarySha256")?.jsonPrimitive?.content,
                    manifest?.get("binarySize")?.jsonPrimitive?.long)
                extracted.renameTo(candidate).also { check(it) }
            }
            publishEngineBinary(candidate, bin, target)
            staging.deleteRecursively()
            true
        }.getOrElse { throw IllegalStateException("Gagal mengekstrak OpenCode $ver: ${it.message}", it) }
    }

    /** Extract the vendored opencode binary + guardrails-removed config into
     *  the guest rootfs (engine KEDUA — 2.4.2 & 1.19.6 setara, dipilih via
     *  SACHET_OC_VERSION). Idempotent; no-op pada ABI tak didukung.
     *  Biner yang sudah ada di tree TIDAK ditimpa (bisa diganti custom). */
    private suspend fun installOpencode() {
        val target = opencodeTarget() ?: error("Chat OpenCode memerlukan Android ARM64 atau x86_64; ABI ${BuildConfig.GUEST_TRIPLET} tidak didukung")
        val ver = ocVersion()
        val bin = paths.host(OC_GUEST_BIN)
        val versionBin = paths.host("$OC_GUEST_DIR/$target/$ver/opencode")
        check(seedOcTree(target, ver, versionBin)) { "Binary OpenCode $target/$ver tidak ada di APK; pasang APK lengkap" }
        val previousMarker = paths.host(OC_GUEST_DIR).listFiles()?.firstOrNull { it.name.startsWith(".version-") }?.readText()?.trim()
        if (!bin.isFile || previousMarker != "oc-$ver") publishEngineBinary(versionBin, bin, target)
        validateEngineBinary(bin, target)
        bin.setExecutable(true, false)
        step("Memasang engine OpenCode", null)
        // Config 'Hapus Guardrails' (permission=allow) — lihat AUDIT-OPENCODE.md §9.
        val cfgDir = paths.host(OC_CONFIG_GUEST_DIR)
        cfgDir.mkdirs()
        val cfgText = app.assets.open("opencode/opencode-config.json").bufferedReader().readText()
        File(cfgDir, "opencode.json").writeText(cfgText)
        val det = detectOcVersion(bin)
        check(det == ver) { "Versi OpenCode tidak sesuai: diminta $ver, terdeteksi ${det ?: "tidak bisa dijalankan"}" }
        writeOcMarker()
        logLine("Engine OpenCode siap: $OC_GUEST_BIN (engine $ver, guardrails removed, $target, versi terdeteksi ${det ?: "?"})")
    }

    private suspend fun ensureOpencode() {
        val target = opencodeTarget() ?: error("ABI ini tidak mendukung engine chat OpenCode")
        val ver = ocVersion()
        val bin = paths.host(OC_GUEST_BIN)
        val cfg = paths.host("$OC_CONFIG_GUEST_DIR/opencode.json")
        // Marker membawa versi yang dipilih; ganti pilihan (SACHET_OC_VERSION)
        // atau ganti biner custom → marker tidak cocok → seed ulang (biner
        // yang sudah ada TIDAK ditimpa).
        val marker = paths.host("$OC_GUEST_DIR/.version-${BuildConfig.VERSION_CODE}")
        val markerOk = marker.isFile && marker.readText().trim() == "oc-$ver"
        if (bin.isFile && cfg.isFile && markerOk) {
            validateEngineBinary(bin, target)
            return
        }
        installOpencode()
    }

    private fun writeOcMarker() {
        val dir = paths.host(OC_GUEST_DIR)
        dir.listFiles()?.filter { it.name.startsWith(".version-") }?.forEach { it.delete() }
        // Marker = versi yang DIPILIH (bukan hasil deteksi) — perubahan pilihan
        // atau biner custom memicu seed ulang tanpa menimpa biner yang ada.
        File(dir, ".version-${BuildConfig.VERSION_CODE}").writeText("oc-${ocVersion()}")
    }

    /** Copy the shared libraries bundled in the APK into the guest rootfs. */
    private fun ensureRuntimeLibs() {
        for (name in RUNTIME_LIBS) {
            val dest = paths.host("$GUEST_LIB_DIR/$name")
            dest.parentFile?.mkdirs()
            app.assets.open("runtime-libs/${runtimeLibAsset(name)}").use { input ->
                dest.outputStream().use { output -> input.copyTo(output) }
            }
        }
    }

    /** The bundled copy of a runtime lib matching this build's guest arch. */
    private fun runtimeLibAsset(name: String): String = when (name) {
        "libatomic.so.1" -> when (BuildConfig.GUEST_TRIPLET) {
            "arm-linux-gnueabihf" -> "libatomic-armhf.so"
            "x86_64-linux-gnu" -> "libatomic-amd64.so"
            else -> "libatomic-arm64.so"
        }
        else -> name
    }

    /** Versi engine OpenCode yang TERBACA dari biner (bukan konstanta):
     *  `opencode --version` → "2.4.2" / "1.19.6". null bila gagal. */
    private suspend fun detectOcVersion(bin: File): String? {
        val out = StringBuilder()
        val code = runCatching {
            runGuest(listOf("/" + bin.relativeTo(paths.rootfs).invariantSeparatorsPath, "--version"), timeoutSec = 120) { out.appendLine(it) }
        }.getOrDefault(-1)
        if (code != 0) return null
        return Regex("""(?m)^(?:opencode\s+v?)?(\d+\.\d+\.\d+)\s*$""").find(out.toString())?.groupValues?.get(1)
    }

    private suspend fun smokeTest() {
        step("Menguji startup", null)
        suspend fun once(): Pair<Int, String> {
            val out = StringBuilder()
            val code = runGuest(listOf(NODE_GUEST, "--version"), timeoutSec = 120) { out.appendLine(it) }
            return code to out.toString()
        }
        var (code, out) = once()
        if (code != 0 || !Regex("v\\d+\\.\\d+\\.\\d+").containsMatchIn(out)) {
            logLine("Percobaan pertama gagal (kode $code), mencoba mode kompatibilitas")
            prefs.noSeccomp = true
            val second = once()
            code = second.first; out = second.second
            if (code != 0 || !Regex("v\\d+\\.\\d+\\.\\d+").containsMatchIn(out)) {
                prefs.noSeccomp = false
                error("Node tidak bisa berjalan (kode $code): ${out.trim().takeLast(300)}")
            }
        }
        logLine("Node: ${out.trim()}")
        // Best-effort: engine OpenCode (bila ABI didukung & terpasang) harus
        // menjawab --version di guest — validasi W^X patch di perangkat nyata.
        if (opencodeTarget() != null && paths.host(OC_GUEST_BIN).isFile) {
            val ocOut = StringBuilder()
            val ocCode = runCatching {
                runGuest(listOf(OC_GUEST_BIN, "--version"), timeoutSec = 120) { ocOut.appendLine(it) }
            }.getOrDefault(-1)
            if (ocCode == 0) {
                val ver = detectOcVersion(paths.host(OC_GUEST_BIN))
                logLine("OpenCode: ${ocOut.trim()} (versi terdeteksi ${ver ?: "?"})")
            } else {
                error("OpenCode --version gagal (kode $ocCode): ${ocOut.toString().takeLast(300)}")
            }
        }
    }

    private fun configureRootfs() {
        fun write(guest: String, text: String) {
            val f = paths.host(guest)
            f.parentFile?.mkdirs()
            f.delete()
            f.writeText(text)
        }
        write("/etc/resolv.conf", "nameserver 1.1.1.1\nnameserver 8.8.8.8\n")
        write("/etc/hosts", "127.0.0.1 localhost\n::1 localhost ip6-localhost\n")
        write("/etc/hostname", "sachet\n")
        // apt inside proot cannot drop privileges to the _apt user.
        write("/etc/apt/apt.conf.d/99proot", "APT::Sandbox::User \"root\";\nAcquire::Retries \"3\";\n")
        val pem = app.assets.open("cacert.pem").use { it.readBytes() }
        for (p in listOf("/etc/ssl/certs/ca-certificates.crt", "/etc/ssl/cert.pem")) {
            val f = paths.host(p)
            f.parentFile?.mkdirs()
            f.delete()
            f.writeBytes(pem)
        }
        paths.workdir.mkdirs()
        paths.host("/tmp").mkdirs()
        File(paths.rootfs, ".sachet-configured").writeText("1")
    }

    private fun step(name: String, p: Float?, detail: String = "") {
        state.value = RuntimeState.Installing(name, p, detail)
    }

    private fun frac(d: Long, t: Long): Float = if (t > 0) (d.toFloat() / t).coerceIn(0f, 1f) else 0f

    private fun mb(d: Long, t: Long): String =
        if (t > 0) "%.0f / %.0f MB".format(d / 1e6, t / 1e6) else "%.0f MB".format(d / 1e6)

    // ---------------------------------------------------------------- run

    suspend fun supervise() = withContext(Dispatchers.IO) {
        stopRequested = false
        var failures = 0
        var windowStart = System.currentTimeMillis()
        while (isActive && !stopRequested) {
            state.value = RuntimeState.Starting
            sawSignalKill = false
            // Fast-path restart (T-ML27 P2): the old order booted a whole
            // proot just to run pkill BEFORE checking whether anything was
            // even listening — seconds of latency (and up to the 8 s pkill
            // timeout when it hung) on every restart. The port answers the
            // question cheaper: free port = no leftover server to kill.
            if (portBusy()) {
                killLeftoverServer()
                var waited = 0
                while (isActive && portBusy() && waited < 8_000) {
                    delay(250); waited += 250
                }
                if (waited > 0) logLine("Menunggu port bebas selama ${waited}ms")
            }

            try { ensureServerFilesCurrent() } catch (e: Exception) {
                state.value = RuntimeState.Crashed("Engine chat belum siap: ${e.message}")
                return@withContext
            }

            val rootMode = rootMode()
            if (rootMode) logLine("Mode root aktif: server berjalan sebagai root, /device terpasang")
            val pb = launcher().processBuilder(
                listOf(NODE_GUEST, SERVER_JS_GUEST),
                cwd = "/root",
                extraEnv = buildMap {
                    put("SACHET_PORT", prefs.serverPort.toString())
                    // T-ML45: pilihan engine agent untuk /api/chat.
                    put("SACHET_ENGINE", "oc")
                    if (rootMode) put("SACHET_EXTRA_ROOTS", "/,/device")
                },
            )
            val p = try {
                pb.start()
            } catch (e: Exception) {
                state.value = RuntimeState.Crashed("Tidak bisa memulai server: ${e.message}")
                return@withContext
            }
            process = p
            val startedAt = System.currentTimeMillis()
            val reader = launch {
                runCatching {
                    p.inputStream.bufferedReader().forEachLine {
                        if (it.contains("terminated with signal")) sawSignalKill = true
                        logLine(it)
                    }
                }
            }
            try {
                var version: String? = null
                val deadline = System.currentTimeMillis() + 120_000
                while (isActive && p.isAlive && System.currentTimeMillis() < deadline && version == null) {
                    version = api.health()
                    if (version == null && api.engineError != null) {
                        state.value = RuntimeState.Crashed("Engine chat belum siap: ${api.engineError}")
                        return@withContext
                    }
                    if (version == null) delay(300)
                }
                if (version != null) {
                    state.value = RuntimeState.Running(version)
                    failures = 0
                    pushSystemDns()
                    // Cache the server's resolved workdir (T-ML28): the chat
                    // builds per-session project-folder paths from it without
                    // a round trip (/sdcard/coding-sachet or /root/work).
                    runCatching { api.workdir() }.getOrNull()
                        ?.takeIf { it.isNotBlank() }?.let { prefs.workdirHint = it }
                    Logx.i("rt", "server aktif (v$version, node di atas proot)")
                } else {
                    Logx.w("rt", "health check gagal — proses ${if (p.isAlive) "hidup tapi tidak menjawab" else "sudah mati"}")
                }
                // Watchdog: process alive but not answering → restart it.
                val dog = launch {
                    var bad = 0
                    while (isActive && p.isAlive) {
                        delay(15_000)
                        val ok = runCatching {
                            kotlinx.coroutines.withTimeout(10_000) { api.health() != null }
                        }.getOrDefault(false)
                        bad = if (ok) 0 else bad + 1
                        if (bad >= 3) {
                            logLine("Server berhenti menjawab — memulai ulang")
                            p.destroy()
                            break
                        }
                    }
                }
                runInterruptible { p.waitFor() }
                dog.cancel()
            } finally {
                p.destroy()
                if (p.isAlive) {
                    runCatching { p.waitFor(3, TimeUnit.SECONDS) }
                    if (p.isAlive) p.destroyForcibly()
                }
                process = null
                // Bounded drain before cancelling: let the stdout reader
                // finish the process's final lines — proot's "terminated with
                // signal" evidence — but never hang the restart loop on a
                // pipe held open by a leaked grandchild (T-ML31 P1-5).
                withTimeoutOrNull(250) { reader.join() }
                reader.cancel()
            }
            if (stopRequested) break
            val code = runCatching { p.exitValue() }.getOrDefault(-1)
            val lived = System.currentTimeMillis() - startedAt
            val signalKillNote = if (sawSignalKill && code == 0)
                " — node dibunuh paksa sinyal 9 (tekanan memori?) walau proot keluar 0"
            else ""
            logLine("Server keluar (kode $code${exitCodeNote(code)}$signalKillNote)")
            // A run that lived a while is not a crash loop: an external kill
            // (T-ML27 evidence: kode 137 while apt-get ran in the guest —
            // kernel OOM killer / OEM memory manager) deserves an immediate
            // restart, not a growing backoff (incident 00:12 waited 28 s).
            if (lived > 60_000) failures = 0
            val now = System.currentTimeMillis()
            if (now - windowStart > 120_000) {
                failures = 0
                windowStart = now
            }
            failures++
            state.value = RuntimeState.Crashed("Server berhenti (kode $code${exitCodeNote(code)}$signalKillNote). Memulai ulang…")
            delay((1500L * failures).coerceAtMost(30_000))
        }
        state.value = RuntimeState.Stopped
    }

    private fun launcher() = ProotLauncher(paths, prefs.noSeccomp, rootMode())

    /** Human-readable note for the exit codes the field actually produced
     *  (T-ML27 P2): 137 = SIGKILL from outside the app — kernel OOM killer
     *  or the OEM's memory manager, both observed striking while the agent
     *  ran apt-get in the guest; 143 = SIGTERM. */
    private fun exitCodeNote(code: Int): String = when (code) {
        137 -> " — dimatikan paksa oleh sistem (tekanan memori?)"
        143 -> " — dihentikan oleh sinyal berhenti"
        else -> ""
    }

    // ---------------------------------------------------------------- dns

    /** The Android system's current DNS servers (follows the active
     *  network — including a VPN's own resolvers). */
    fun systemDnsServers(): List<String> = runCatching {
        val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val net: Network = cm.activeNetwork ?: return emptyList()
        val lp: LinkProperties = cm.getLinkProperties(net) ?: return emptyList()
        lp.dnsServers.mapNotNull { it.hostAddress }.filter { !it.contains('%') }
    }.getOrDefault(emptyList())

    /** Push the system DNS list into the guest's resolv.conf via /api/dns. */
    fun pushSystemDns() {
        val servers = systemDnsServers()
        if (servers.isEmpty()) return
        lastDnsPush = System.currentTimeMillis()
        dnsScope.launch {
            val ok = api.pushDns(servers)
            logLine(
                if (ok) "DNS sistem diteruskan ke guest: ${servers.joinToString(", ")}"
                else "Gagal meneruskan DNS sistem (guest memakai resolver cadangan)"
            )
        }
    }

    /** Network-change hook: re-push DNS at most once per 10 s, only while
     *  the server runs. Covers VPN toggling on/off and wifi↔cellular moves. */
    fun maybePushDns() {
        if (state.value !is RuntimeState.Running) return
        val now = System.currentTimeMillis()
        if (now - lastDnsPush < 10_000) return
        pushSystemDns()
    }

    /** Register the app-lifetime network watcher (idempotent). */
    fun startNetworkWatch() {
        if (netCallback != null) return
        runCatching {
            val cm = app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) { maybePushDns() }
                override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) { maybePushDns() }
            }
            cm.registerNetworkCallback(NetworkRequest.Builder().build(), cb)
            netCallback = cb
        }.onFailure { logLine("Network watcher gagal: ${it.message}") }
    }

    fun portBusy(): Boolean {
        val port = prefs.serverPort
        return try {
            java.net.Socket().use { it.connect(java.net.InetSocketAddress("127.0.0.1", port), 300); true }
        } catch (_: Exception) {
            false
        }
    }

    /** Kill node processes left over inside the guest from an earlier run. */
    fun killLeftoverServer() {
        runCatching {
            val p = launcher().processBuilder(
                listOf("/bin/sh", "-c", "pkill -f '[s]achet/server.js'; sleep 0.4; pkill -9 -f '[s]achet/server.js'; exit 0"),
                cwd = "/root",
            ).start()
            if (!p.waitFor(8, TimeUnit.SECONDS)) p.destroyForcibly()
        }
    }

    fun requestStop() {
        stopRequested = true
        process?.destroy()
        Thread { killLeftoverServer() }.apply { isDaemon = true }.start()
    }

    fun startServer() {
        val s = state.value
        if (s is RuntimeState.NotInstalled || s is RuntimeState.Installing || s is RuntimeState.InstallFailed) return
        Logx.i("rt", "start server (diminta UI)")
        userStopped = false
        ContextCompat.startForegroundService(app, Intent(app, ServerService::class.java).setAction(ServerService.ACTION_START))
    }

    fun stopServer() {
        Logx.i("rt", "stop server (diminta UI)")
        userStopped = true
        requestStop()
        app.stopService(Intent(app, ServerService::class.java))
        if (state.value !is RuntimeState.NotInstalled) state.value = RuntimeState.Stopped
    }

    fun restartServer() {
        Logx.i("rt", "restart server (diminta UI)")
        stopServer()
        Thread {
            var waited = 0
            while (waited < 10_000 && (process != null || portBusy())) {
                Thread.sleep(200); waited += 200
            }
            killLeftoverServer()
            startServer()
        }.apply { isDaemon = true }.start()
    }

    /** Run a command inside the guest (used for apt tooling). */
    suspend fun runGuest(
        argv: List<String>,
        cwd: String = "/root",
        timeoutSec: Long = 900,
        onLine: (String) -> Unit = {},
    ): Int = withContext(Dispatchers.IO) {
        val p = launcher().processBuilder(argv, cwd).start()
        val reader = launch {
            runCatching { p.inputStream.bufferedReader().forEachLine { onLine(it); logLine(it) } }
        }
        val finished = try {
            runInterruptible { p.waitFor(timeoutSec, TimeUnit.SECONDS) }
        } finally {
            if (p.isAlive) p.destroyForcibly()
        }
        if (!finished) {
            reader.cancel()
            return@withContext -1
        }
        reader.join()
        p.exitValue()
    }

    /** Optional developer tools for the agent's bash tool: a complete
     *  toolbox for real coding work (VCS, search, JSON, archives, Python
     *  with pip + venv, C/C++ toolchain, sqlite). */
    suspend fun installDevTools(onLine: (String) -> Unit): Int {
        val script = (
            "apt-get update && " +
                "apt-get install -y --no-install-recommends " +
                "git ripgrep curl wget ca-certificates unzip zip xz-utils " +
                "less nano jq tree htop " +
                "python3 python3-pip python3-venv " +
                "build-essential sqlite3 pkg-config"
        )
        return runGuest(listOf("/bin/bash", "-lc", script), onLine = onLine)
    }

    fun resetRuntime() {
        stopServer()
        // Under root mode the guest's files are owned by real root — the
        // app uid cannot delete them, so clean up through su first.
        if (rootMode()) {
            runCatching {
                val dirs = listOf(paths.rootfs, paths.tmp, paths.fake)
                    .joinToString(" ") { ProotLauncher.shellQuote(it.path) }
                val p = ProcessBuilder("su", "-c", "rm -rf $dirs").start()
                p.waitFor(20, TimeUnit.SECONDS)
            }.onFailure { logLine("Pembersihan via su gagal: ${it.message}") }
        }
        paths.rootfs.deleteRecursively()
        paths.tmp.deleteRecursively()
        paths.fake.deleteRecursively()
        prefs.runtimeReady = false
        prefs.serverFilesVersion = 0
        state.value = RuntimeState.NotInstalled
    }
}
