package id.codingsachet.mobile.ui

import id.codingsachet.mobile.data.Session
import id.codingsachet.mobile.data.Msg
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ToolPersistenceTest {
    @Test fun legacySessionDefaultsAndPartialResultMetadataRoundTrip() {
        val legacy = Json.decodeFromString<Session>("""{"id":"old","title":"Chat","created":0,"model":"m","messages":[{"role":"assistant","content":"old"}]}""")
        assertNull(legacy.messages.single().engineMessageId)
        assertTrue(legacy.partialToolResults.isEmpty())
        assertFalse(legacy.runPending)
        val pending = legacy.copy(runPending = true, partialAssistant = Msg("assistant", engineMessageId = "s:m"),
            partialToolResults = listOf(Msg("tool", "output", toolCallId = "t", engineMessageId = "s:m", toolOk = false,
                toolData = buildJsonArray { add("text block") },
                toolMetadata = buildJsonObject { put("exitCode", 2); put("truncated", true) })))
        val restored = Json.decodeFromString<Session>(Json.encodeToString(pending))
        restored.restorePartial()
        assertTrue(restored.runPending)
        val result = restored.messages.last()
        assertEquals(false, result.toolOk)
        assertEquals(pending.partialToolResults.single().toolData, result.toolData)
        assertEquals(2, result.toolMetadata!!["exitCode"]!!.jsonPrimitive.int)
        assertTrue(result.toolMetadata["truncated"]!!.jsonPrimitive.boolean)
    }
}
