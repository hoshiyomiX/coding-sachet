package id.codingsachet.mobile.ui

/** Local preparation/transport status does not prove generation is alive. */
fun countsAsChatActivity(type: String?): Boolean = type in setOf(
    "think", "text", "tool", "toolend", "message", "toolresult", "usage", "done", "error",
)

fun chatProgressLabel(stage: String?): String? = when (stage) {
    "engine" -> "Menyiapkan asisten…"
    "session" -> "Menyiapkan percakapan…"
    "prompt_send" -> "Mengirim pesan…"
    "waiting" -> "Menunggu jawaban…"
    "waiting_next" -> "Menunggu langkah berikutnya…"
    "retry_wait" -> "Menunggu asisten mencoba lagi…"
    else -> null
}
