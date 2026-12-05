package id.codingsachet.mobile.api

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class ServerRecoveryTest {
    @Test fun waitsForReachableServerAndPreviousRunCleanup() = runBlocking {
        var probes = 0
        var clock = 0L
        val recovered = awaitFreshServer(
            valid = { true },
            probe = {
                when (++probes) {
                    1 -> null // A cached Running state cannot bypass this failure.
                    2 -> ServerHealth("v", "same-process", 1)
                    3 -> ServerHealth("v", "", 0) // Old/unknown health protocol.
                    else -> ServerHealth("v", "new-process", 0)
                }
            },
            now = { clock }, pause = { clock += 500 },
        )
        assertEquals(4, probes)
        assertEquals("new-process", recovered?.instanceId)
    }

    @Test fun cancellationDuringProbeCannotResumeEvenIfHealthSucceeds() = runBlocking {
        var valid = true
        assertNull(awaitFreshServer(
            valid = { valid },
            probe = { valid = false; ServerHealth("v", "server", 0) },
            pause = { fail("cancelled recovery must not pause or retry") },
        ))
    }

    @Test fun timeoutDoesNotAcceptLateOrStillBusyHealth() = runBlocking {
        var clock = 0L
        assertNull(awaitFreshServer(
            valid = { true },
            probe = { clock += 1000; ServerHealth("v", "server", 0) },
            timeoutMs = 1000, now = { clock },
        ))
        clock = 0
        var probes = 0
        assertNull(awaitFreshServer(
            valid = { true },
            probe = { probes++; ServerHealth("v", "server", 1) },
            timeoutMs = 1000, now = { clock }, pause = { clock += 500 },
        ))
        assertEquals(2, probes)
    }
}
