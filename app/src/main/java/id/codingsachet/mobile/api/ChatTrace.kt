package id.codingsachet.mobile.api

import id.codingsachet.mobile.Logx
import java.time.Instant
import java.util.UUID

/** Monotonic timings within Android; UTC and IDs correlate with guest logs.
 * Fields supplied here contain counts/stages only, never chat text or keys. */
class ChatTrace(
    val requestId: String = UUID.randomUUID().toString(),
    private val started: Long = System.nanoTime(),
) {
    val attemptId: String = UUID.randomUUID().toString()
    private val seen = mutableSetOf<String>()

    fun attempt(): ChatTrace = ChatTrace(requestId, started).also { it.mark("attempt") }

    @Synchronized fun mark(stage: String, details: String = "") {
        val ms = (System.nanoTime() - started) / 1_000_000.0
        Logx.i("latency", "requestId=$requestId attemptId=$attemptId utc=${Instant.now()} stage=$stage ms=$ms $details")
    }

    @Synchronized fun first(stage: String) {
        if (seen.add(stage)) mark(stage)
    }
}
