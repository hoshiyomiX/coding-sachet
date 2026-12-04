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
}
