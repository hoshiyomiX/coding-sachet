package id.codingsachet.mobile.ui

import id.codingsachet.mobile.data.Msg
import id.codingsachet.mobile.data.Session
import id.codingsachet.mobile.data.upsertEngineMessage
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ToolHistoryTest {
    @Test fun replayAndLateResultsRetainStatusAndSeparateMessages() {
        val history = mutableListOf(Msg("user", "hello"))
        history.upsertEngineMessage(Msg("assistant", engineMessageId = "s:m1"))
        history.upsertEngineMessage(Msg("assistant", "updated", engineMessageId = "s:m1"))
        val result = Msg("tool", "", toolCallId = "t", engineMessageId = "s:m1", toolOk = false,
            toolData = buildJsonObject { put("error", "missing") },
            toolMetadata = buildJsonObject { put("exitCode", 1) })
        history.upsertEngineMessage(result)
        history.upsertEngineMessage(result.copy(content = "missing file"))
        history.upsertEngineMessage(result.copy(engineMessageId = "s:m2", toolOk = true))
        assertEquals(4, history.size)
        assertEquals("updated", history[1].content)
        assertEquals(false, history[2].toolOk)
        assertEquals("missing file", history[2].content)
        assertEquals(1, history[2].toolMetadata!!["exitCode"]!!.jsonPrimitive.int)
        assertEquals(result.toolData, history[2].toolData)
        assertEquals(true, history[3].toolOk)
        assertNotEquals(toolIdentity("t", "s:m1"), toolIdentity("t", "s:m2"))
        assertEquals("old", toolIdentity("old", null))
    }

    @Test fun legacyMessagesAreNeverDeduplicatedWithoutIdentity() {
        val history = mutableListOf<Msg>()
        repeat(2) { history.upsertEngineMessage(Msg("assistant", "same")) }
        assertEquals(2, history.size)
        assertNull(history[0].toolOk)
        assertNull(history[0].toolMetadata)
    }

    @Test fun interruptedTurnRestoresCompletedToolsOnceAndKeepsMissingResultsUnknown() {
        val session = Session("s", "Chat", 0, "model")
        session.partialAssistant = Msg("assistant", engineMessageId = "s:m")
        session.partialToolResults = listOf(Msg("tool", "read output", toolCallId = "t", engineMessageId = "s:m", toolOk = true))
        session.restorePartial()
        session.restorePartial()
        assertEquals(2, session.messages.size)
        assertEquals(true, session.messages[1].toolOk)
        assertTrue(session.partialToolResults.isEmpty())
        assertNull(session.partialAssistant)
    }
}
