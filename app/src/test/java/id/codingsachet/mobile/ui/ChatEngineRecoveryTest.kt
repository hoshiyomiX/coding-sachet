package id.codingsachet.mobile.ui

import id.codingsachet.mobile.data.Msg
import id.codingsachet.mobile.data.Session
import org.junit.Assert.*
import org.junit.Test

class ChatEngineRecoveryTest {
    @Test fun processDeathRestoresPartialOutputAndOffersContinuationWithoutStartingARun() {
        val session = Session("pending", "Chat", 0, "model",
            messages = mutableListOf(Msg("user", "hello")),
            partialAssistant = Msg("assistant", "saved partial"), runPending = true)
        val engine = ChatEngine(session)
        assertFalse(engine.busy)
        assertTrue(engine.live.value?.canContinue == true)
        assertNotNull(engine.live.value?.error)
        assertEquals(listOf("hello", "saved partial"), session.messages.map { it.content })
        assertNull(session.partialAssistant)
        assertTrue(session.runPending)
    }

    @Test fun pendingUserMessageCanBeContinuedAndCompletedHistoryHasNoInterruption() {
        val session = Session("user", "Chat", 0, "model",
            messages = mutableListOf(Msg("user", "hello")), runPending = true)
        assertTrue(ChatEngine(session).live.value?.canContinue == true)
        assertNull(ChatEngine(session.copy(runPending = false)).live.value)
    }
}
