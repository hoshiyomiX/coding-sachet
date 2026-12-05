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

    companion object {
        private val recent = ArrayDeque<String>()
        @Synchronized private fun retain(line: String) {
            recent.addLast(line)
            while (recent.size > 200) recent.removeFirst()
        }
        @Synchronized fun snapshot(): List<String> = recent.toList()
    }

    fun attempt(): ChatTrace = ChatTrace(requestId, started).also { it.mark("attempt") }

    @Synchronized fun mark(stage: String, details: String = "") {
        val ms = (System.nanoTime() - started) / 1_000_000.0
        val line = "requestId=$requestId attemptId=$attemptId utc=${Instant.now()} stage=$stage ms=$ms $details"
        retain(line)
        Logx.i("latency", line)
    }

    @Synchronized fun first(stage: String) {
        if (seen.add(stage)) mark(stage)
    }
}
