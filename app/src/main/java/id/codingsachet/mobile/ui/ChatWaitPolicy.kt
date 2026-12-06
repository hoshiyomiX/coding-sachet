package id.codingsachet.mobile.ui

/** Deadlines use the caller's monotonic clock; queue heartbeats are not progress. */
internal class ChatWaitPolicy(
    private val queueMs: Long = 630_000,
    private val silenceMs: Long = 540_000,
) {
    private var attempt = -1L
    private var deadline = Long.MAX_VALUE
    private var running = false
    var queued = false
        private set

    fun reset(attempt: Long, now: Long) {
        this.attempt = attempt
        deadline = now + silenceMs
        running = false
        queued = false
    }

    fun event(attempt: Long, type: String?, now: Long, progress: Boolean) {
        if (this.attempt != attempt) return
        if (type == "queued") {
            if (!running && !queued) { queued = true; deadline = now + queueMs }
            return
        }
        if (type == "started" || type == "status" || progress) {
            if (!running) { running = true; queued = false; deadline = now + silenceMs }
        }
        if (progress) deadline = now + silenceMs
    }

    fun expired(now: Long): Boolean = now >= deadline
    fun clear() { attempt = -1L; deadline = Long.MAX_VALUE; queued = false; running = false }
}
