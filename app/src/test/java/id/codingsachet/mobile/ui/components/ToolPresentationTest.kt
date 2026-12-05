package id.codingsachet.mobile.ui.components

import id.codingsachet.mobile.ui.ToolCardUi
import id.codingsachet.mobile.ui.EnStrings
import id.codingsachet.mobile.ui.IdStrings
import org.junit.Assert.*
import org.junit.Test

class ToolPresentationTest {
    @Test
    fun summariesDecodeEscapedCommandsAndNativeFilePaths() {
        assertEquals("echo \"hello\"", summarize(ToolCardUi(id = "shell", name = "bash", args = """{"command":"echo \"hello\""}""")))
        assertEquals("/work/Main.kt", summarize(ToolCardUi(id = "read", name = "read", args = """{"filePath":"/work/Main.kt"}""")))
        assertEquals("/work/old.kt", summarize(ToolCardUi(id = "edit", name = "edit", args = """{"file_path":"/work/old.kt"}""")))
        assertNull(firstJsonField("partial {", "command"))
        assertNull(firstJsonField("{}", "path"))
    }

    @Test
    fun summariesIncludeSearchScopeAndReadWindowWithoutChangingNativeNames() {
        assertEquals("echo ok", summarize(ToolCardUi("1", "shell", """{"command":"echo ok"}""")))
        assertEquals("/work/a.kt · offset=5 · limit=20", summarize(ToolCardUi("2", "read_lines", """{"path":"/work/a.kt","from":5,"count":20}""")))
        assertEquals("TODO · path=src · include=*.kt", summarize(ToolCardUi("3", "grep", """{"pattern":"TODO","path":"src","include":"*.kt"}""")))
        assertEquals("bash", toolKind("terminal"))
        assertEquals("custom-tool", toolKind("custom-tool"))
    }

    @Test
    fun groupBreakdownCombinesAliasesAndKeepsNativeNames() {
        val cards = listOf("bash", "shell", "terminal", "read", "read_file", "MyTool")
            .mapIndexed { index, name -> ToolCardUi("$index", name, "{}") }
        for (s in listOf(IdStrings, EnStrings)) {
            assertEquals("${s.toolBash} ×3 · ${s.toolRead} ×2 · MyTool ×1", toolGroupBreakdown(cards, s))
        }
    }

    @Test
    fun collapsedSummaryShowsRunningAndFailedAlongsideOtherStates() {
        val cards = listOf(
            ToolCardUi("running", "bash", """{"command":"pwd"}"""),
            ToolCardUi("failed", "edit", "{}", output = "denied", ok = false),
            ToolCardUi("interrupted", "read", "{}", interrupted = true),
            ToolCardUi("unknown", "read", "{}", output = "legacy result"),
            ToolCardUi("done", "write", "{}", output = "saved", ok = true),
        )
        assertEquals(ToolStatus.entries.toList(), cards.map { toolStatus(it) })
        for (s in listOf(IdStrings, EnStrings)) {
            val status = toolGroupStatusText(cards, s)
            for (label in listOf(s.toolRunning, s.toolFailed, s.toolInterrupted, s.toolUnknownStatus, s.toolDone)) {
                assertTrue(status, status.contains("$label ×1"))
            }
            assertEquals(String.format(s.toolActiveFmt, "${s.toolBash} · pwd"), toolGroupActiveText(cards, s))
        }
    }

    @Test
    fun completionEvidenceTakesPrecedenceOverAnInterruptedFlag() {
        assertEquals(ToolStatus.Done, toolStatus(ToolCardUi("done", "read", "{}", ok = true, interrupted = true)))
        assertEquals(ToolStatus.Failed, toolStatus(ToolCardUi("failed", "read", "{}", ok = false, interrupted = true)))
        assertEquals(ToolStatus.Unknown, toolStatus(ToolCardUi("unknown", "read", "{}", output = "", interrupted = true)))
        assertNull(toolGroupActiveText(listOf(ToolCardUi("done", "read", "{}", ok = true)), EnStrings))
    }

    @Test
    fun parallelActiveToolsRemainNamedInTheSummary() {
        val cards = listOf(ToolCardUi("one", "bash", "{}"), ToolCardUi("two", "read", "{}"))
        for (s in listOf(IdStrings, EnStrings)) {
            assertEquals(String.format(s.toolActiveFmt, "${s.toolBash} ×1 · ${s.toolRead} ×1"), toolGroupActiveText(cards, s))
        }
    }
}
