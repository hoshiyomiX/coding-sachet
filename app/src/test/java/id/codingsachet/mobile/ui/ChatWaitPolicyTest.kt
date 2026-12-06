package id.codingsachet.mobile.ui

import org.junit.Assert.*
import org.junit.Test

class ChatWaitPolicyTest {
    @Test fun queueHasItsOwnFixedDeadline() {
        val policy = ChatWaitPolicy()
        policy.reset(1, 0)
        policy.event(1, "queued", 1, false)
        policy.event(1, "queued", 550_000, false)
        assertFalse(policy.expired(550_000))
        assertTrue(policy.expired(630_001))
    }

    @Test fun startedTransitionsOnceAndIgnoresLateQueueOrStaleAttempt() {
        val policy = ChatWaitPolicy(queueMs = 630, silenceMs = 540)
        policy.reset(1, 0)
        policy.event(1, "queued", 0, false)
        policy.event(1, "started", 500, false)
        policy.event(1, "started", 600, false)
        policy.event(1, "queued", 650, false)
        policy.event(0, "text", 900, true)
        assertFalse(policy.queued)
        assertTrue(policy.expired(1040))
        policy.event(1, "text", 1040, true)
        assertFalse(policy.expired(1041))
        policy.clear()
        policy.event(1, "queued", 2000, false)
        assertFalse(policy.queued)
    }
}
