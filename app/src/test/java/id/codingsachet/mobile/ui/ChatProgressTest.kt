package id.codingsachet.mobile.ui

import org.junit.Assert.*
import org.junit.Test

class ChatProgressTest {
    @Test fun preparationAndTransportCannotKeepGenerationAlive() {
        listOf(null, "status", "queued", "started", "model", "ping", "retry", "unknown").forEach {
            assertFalse("local/transport event $it must not reset the generation watchdog", countsAsChatActivity(it))
        }
        listOf("think", "text", "tool", "toolend", "message", "toolresult", "usage", "done", "error").forEach {
            assertTrue(countsAsChatActivity(it))
        }
        assertEquals("Menunggu jawaban…", chatProgressLabel("waiting"))
        assertEquals("Menunggu jawaban lanjutan…", chatProgressLabel("waiting_next"))
        assertEquals("Mencoba lagi…", chatProgressLabel("retry_wait"))
        assertNull(chatProgressLabel("unknown"))
    }
}
