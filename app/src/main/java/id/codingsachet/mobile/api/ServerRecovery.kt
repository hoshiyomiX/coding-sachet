package id.codingsachet.mobile.api

import kotlinx.coroutines.delay

data class ServerHealth(
    val version: String,
    val instanceId: String,
    val pendingRuns: Int,
) {
    val canResume: Boolean get() = instanceId.isNotBlank() && pendingRuns == 0
}

/** Probe after the failed HTTP call has closed. A cached Running flag cannot
 * prove that a server is reachable or that the previous run has cleaned up. */
internal suspend fun awaitFreshServer(
    valid: () -> Boolean,
    probe: suspend () -> ServerHealth?,
    timeoutMs: Long = 90_000,
    now: () -> Long = { System.nanoTime() / 1_000_000 },
    pause: suspend () -> Unit = { delay(500) },
): ServerHealth? {
    val deadline = now() + timeoutMs
    while (valid() && now() < deadline) {
        val health = probe()
        if (!valid() || now() >= deadline) return null
        if (health?.canResume == true) return health
        pause()
    }
    return null
}
