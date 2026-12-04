package id.codingsachet.mobile.ui.components

import org.junit.Assert.*
import org.junit.Test

class MarkdownBlocksTest {
    @Test
    fun preservesParagraphsAndStructuresListsHeadingsAndQuotes() {
        val blocks = parseMarkdown("# Title\n\nFirst line\nsecond line\n\n- one\n  2. two\n> quote\n> continued\n\n---")
        assertEquals(listOf("heading", "paragraph", "list", "list", "quote", "rule"), blocks.map { it.kind })
        assertEquals("First line\nsecond line", blocks[1].text)
        assertEquals("2.", blocks[3].label)
        assertEquals(1, blocks[3].level)
        assertEquals("quote\ncontinued", blocks[4].text)
    }

    @Test
    fun fencesKeepLanguageIndentationBlankLinesAndLiteralMarkdown() {
        val code = "  # not a heading\n\nprint(\"``` inline\")"
        val blocks = parseMarkdown("Before\n\n```python\n$code\n```\n\nAfter")
        assertEquals(listOf("paragraph", "code", "paragraph"), blocks.map { it.kind })
        assertEquals("python", blocks[1].label)
        assertEquals(code, blocks[1].text)
        assertEquals("After", blocks[2].text)
    }

    @Test
    fun unfinishedStreamingFencesAndLongerDelimitersDoNotLoseContent() {
        assertEquals("val x = 1\n", parseMarkdown("```kotlin\nval x = 1\n").single().text)
        val blocks = parseMarkdown("````text\n```\nliteral fence\n````\nend")
        assertEquals("```\nliteral fence", blocks[0].text)
        assertEquals("end", blocks[1].text)
        assertEquals("text", blocks[0].label)
        assertEquals("abc", parseMarkdown("~~~sh\nabc\n~~~").single().text)
    }

    @Test
    fun inlineBackticksAreNotBlockFencesAndCrLfNormalizes() {
        val blocks = parseMarkdown("A ``` snippet\r\ncontinued\r\n\r\n## Heading")
        assertEquals("A ``` snippet\ncontinued", blocks[0].text)
        assertEquals(2, blocks[1].level)
        assertTrue(parseMarkdown("").isEmpty())
    }

    @Test
    fun linksAllowWebUrlsAndRejectExecutableLocalOrMalformedTargets() {
        assertEquals("https://example.com/path?q=1", safeMarkdownUrl("https://example.com/path?q=1"))
        assertEquals("HTTP://example.com", safeMarkdownUrl("HTTP://example.com"))
        listOf("javascript:alert(1)", "file:///sdcard/key", "intent://open", "data:text/html,x",
            "https://user:password@example.com", "//example.com", "https://", "https://bad host").forEach {
            assertNull(it, safeMarkdownUrl(it))
        }
    }
}
