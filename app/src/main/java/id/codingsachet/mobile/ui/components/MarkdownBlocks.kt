package id.codingsachet.mobile.ui.components

/** Small, streaming-tolerant Markdown subset. Unrecognised syntax stays readable. */
internal data class MarkdownBlock(
    val kind: String,
    val text: String,
    val label: String = "",
    val level: Int = 0,
)

internal fun parseMarkdown(text: String): List<MarkdownBlock> {
    val lines = text.replace("\r\n", "\n").split('\n')
    val blocks = mutableListOf<MarkdownBlock>()
    val fence = Regex("^ {0,3}(`{3,}|~{3,})(.*)$")
    val heading = Regex("^ {0,3}(#{1,6})\\s+(.+)$")
    val list = Regex("^(\\s*)([-+*]|\\d+[.)])\\s+(.+)$")
    var i = 0
    fun startsBlock(line: String): Boolean = line.isBlank() || fence.matches(line) ||
        heading.matches(line) || list.matches(line) || line.trimStart().startsWith(">") ||
        line.trim() in setOf("---", "***", "___")
    while (i < lines.size) {
        val line = lines[i]
        val f = fence.matchEntire(line)
        val h = heading.matchEntire(line)
        val l = list.matchEntire(line)
        when {
            line.isBlank() -> i++
            f != null -> {
                val delimiter = f.groupValues[1]
                val code = mutableListOf<String>()
                i++
                while (i < lines.size) {
                    val close = lines[i].trim()
                    if (close.length >= delimiter.length && close.all { it == delimiter[0] }) break
                    code += lines[i++]
                }
                blocks += MarkdownBlock("code", code.joinToString("\n"), f.groupValues[2].trim().take(40))
                if (i < lines.size) i++
            }
            h != null -> {
                blocks += MarkdownBlock("heading", h.groupValues[2].removeSuffix(" #"), level = h.groupValues[1].length)
                i++
            }
            l != null -> {
                blocks += MarkdownBlock("list", l.groupValues[3], l.groupValues[2], l.groupValues[1].length / 2)
                i++
            }
            line.trimStart().startsWith(">") -> {
                val quote = mutableListOf<String>()
                while (i < lines.size && lines[i].trimStart().startsWith(">")) {
                    quote += lines[i++].trimStart().removePrefix(">").removePrefix(" ")
                }
                blocks += MarkdownBlock("quote", quote.joinToString("\n"))
            }
            line.trim() in setOf("---", "***", "___") -> {
                blocks += MarkdownBlock("rule", "")
                i++
            }
            else -> {
                val paragraph = mutableListOf(lines[i++])
                while (i < lines.size && !startsBlock(lines[i])) paragraph += lines[i++]
                blocks += MarkdownBlock("paragraph", paragraph.joinToString("\n"))
            }
        }
    }
    return blocks
}

/** Only web links are opened from generated content. */
internal fun safeMarkdownUrl(url: String): String? = runCatching {
    val uri = java.net.URI(url)
    url.takeIf { uri.scheme?.lowercase() in setOf("https", "http") && !uri.host.isNullOrBlank() && uri.userInfo == null }
}.getOrNull()
