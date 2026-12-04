package id.codingsachet.mobile.ui.components

import id.codingsachet.mobile.ui.ToolCardUi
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
}
