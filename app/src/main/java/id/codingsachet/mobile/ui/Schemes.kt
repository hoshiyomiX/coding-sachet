package id.codingsachet.mobile.ui

/** Optional task instructions. Sampling stays at engine/model defaults. */
data class Scheme(
    val id: String,
    val labelId: String,
    val labelEn: String,
    val optionsJson: String,
    val systemPrompt: String?,
)

object Schemes {
    const val DEFAULT_ID = "coding"
    const val CUSTOM_ID = "custom"

    val ALL = listOf(
        Scheme("coding", "Coding", "Coding", "", null),
        Scheme("brainstorming", "Brainstorming", "Brainstorming", "",
            "Ikuti bahasa pengguna. Bantu mengeksplorasi ide dengan beberapa alternatif, pro-kontra, dan langkah berikutnya yang relevan. Klarifikasi bila informasi penting belum tersedia."),
        Scheme("menulis", "Menulis", "Writing", "",
            "Ikuti bahasa pengguna. Bantu menulis dan menyunting dengan alur jelas, diksi sesuai pembaca, dan suara asli pengguna tetap terjaga."),
        Scheme("analisis", "Analisis", "Analysis", "",
            "Ikuti bahasa pengguna. Nyatakan asumsi, gunakan bukti yang tersedia, bandingkan penjelasan yang relevan, dan tandai ketidakpastian secara jelas."),
    )

    fun byId(id: String?): Scheme? = ALL.firstOrNull { it.id == id }
    fun storedOptions(scheme: Scheme): String = scheme.optionsJson
    fun storedPrompt(scheme: Scheme): String = scheme.systemPrompt ?: ""
}

/** Folder-safe project names. */
object ProjectNames {
    const val FALLBACK = "proyek"
    private val SAFE_CHAR: (Char) -> Boolean = { c ->
        c in 'a'..'z' || c in 'A'..'Z' || c in '0'..'9' || c == '.' || c == '-' || c == '_'
    }

    fun sanitize(raw: String): String {
        var s = raw.trim().replace(Regex("\\s+"), "-")
        s = s.map { if (SAFE_CHAR(it)) it else '-' }.joinToString("")
        s = s.replace(Regex("-+"), "-").trim('-', '.')
        s = s.take(64).trim('-', '.')
        return s.ifBlank { FALLBACK }
    }
}

fun projectDir(baseWorkdir: String, projectName: String): String {
    val base = baseWorkdir.trim().trimEnd('/')
    return if (base.isEmpty()) ProjectNames.sanitize(projectName)
    else base + "/" + ProjectNames.sanitize(projectName)
}

fun formatTokenCount(tokens: Long): String =
    java.text.NumberFormat.getIntegerInstance(java.util.Locale("id", "ID")).format(tokens)

fun formatIdrAmount(amount: Long): String =
    java.text.NumberFormat.getIntegerInstance(java.util.Locale("id", "ID")).format(amount)
