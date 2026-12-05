package id.codingsachet.mobile.ui.components

import id.codingsachet.mobile.ui.SachetStrings
import id.codingsachet.mobile.ui.ToolCardUi
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

internal fun toolLabel(name: String, s: SachetStrings): String = when (toolKind(name)) {
    "bash" -> s.toolBash
    "read" -> s.toolRead
    "write" -> s.toolWrite
    "edit" -> s.toolEdit
    "list_dir" -> s.toolList
    "todowrite" -> s.toolTodo
    "grep" -> s.toolGrep
    "glob" -> s.toolGlob
    "" -> s.toolUnknown
    else -> name
}

internal fun toolKind(name: String): String = when (name.lowercase()) {
    "shell", "terminal", "run_shell", "bash" -> "bash"
    "read", "read_file", "read_lines" -> "read"
    "write", "write_file" -> "write"
    "list", "ls", "list_dir" -> "list_dir"
    else -> name.lowercase()
}

/** One line summary of the tool call shown when collapsed. */
internal fun summarize(card: ToolCardUi): String = when (toolKind(card.name)) {
    "bash" -> firstJsonField(card.args, "command") ?: card.args.lineSequence().firstOrNull() ?: ""
    "read", "write", "edit" -> fileSummary(card)
    "glob", "grep" -> searchSummary(card)
    "list_dir" -> firstJsonField(card.args, "path") ?: ""
    "todowrite" -> firstJsonField(card.args, "todos")?.take(40) ?: ""
    else -> card.args.take(60)
}.take(72)

internal fun searchSummary(card: ToolCardUi): String = listOfNotNull(
    firstJsonField(card.args, "pattern") ?: firstJsonField(card.args, "query"),
    firstJsonField(card.args, "path")?.let { "path=$it" },
    firstJsonField(card.args, "include")?.let { "include=$it" },
).joinToString(" · ")

internal fun fileSummary(card: ToolCardUi): String {
    val path = firstJsonField(card.args, "filePath") ?: firstJsonField(card.args, "path")
        ?: firstJsonField(card.args, "file_path") ?: ""
    val start = firstJsonField(card.args, "offset") ?: firstJsonField(card.args, "from")
    val count = firstJsonField(card.args, "limit") ?: firstJsonField(card.args, "count")
    // Preserve the engine's argument units rather than guessing line conventions.
    return listOfNotNull(path.takeIf { it.isNotBlank() }, start?.let { "offset=$it" }, count?.let { "limit=$it" }).joinToString(" · ")
}

internal fun firstJsonField(json: String, field: String): String? = runCatching {
    val value = (Json.parseToJsonElement(json) as? JsonObject)?.get(field)
    if (value is JsonPrimitive) value.contentOrNull else value?.toString()
}.getOrNull()

internal enum class ToolStatus { Running, Failed, Interrupted, Unknown, Done }

internal fun toolStatus(card: ToolCardUi): ToolStatus = when {
    card.ok == false -> ToolStatus.Failed
    card.ok == true -> ToolStatus.Done
    card.output != null -> ToolStatus.Unknown
    card.interrupted -> ToolStatus.Interrupted
    else -> ToolStatus.Running
}

internal fun statusLabel(status: ToolStatus, s: SachetStrings): String = when (status) {
    ToolStatus.Running -> s.toolRunning
    ToolStatus.Failed -> s.toolFailed
    ToolStatus.Interrupted -> s.toolInterrupted
    ToolStatus.Unknown -> s.toolUnknownStatus
    ToolStatus.Done -> s.toolDone
}

internal fun toolGroupBreakdown(cards: List<ToolCardUi>, s: SachetStrings): String =
    cards.groupBy { toolKind(it.name) }.entries.sortedByDescending { it.value.size }
        .joinToString(" · ") { (_, calls) -> "${toolLabel(calls.first().name, s)} ×${calls.size}" }

internal fun toolGroupStatusText(cards: List<ToolCardUi>, s: SachetStrings): String {
    val counts = cards.groupingBy { toolStatus(it) }.eachCount()
    return ToolStatus.entries.mapNotNull { status ->
        counts[status]?.let { "${statusLabel(status, s)} ×$it" }
    }.joinToString(" · ")
}

internal fun toolGroupActiveText(cards: List<ToolCardUi>, s: SachetStrings): String? {
    val active = cards.filter { toolStatus(it) == ToolStatus.Running }
    if (active.isEmpty()) return null
    val tools = if (active.size == 1) {
        val card = active.single()
        listOf(toolLabel(card.name, s), summarize(card)).filter { it.isNotBlank() }.joinToString(" · ")
    } else toolGroupBreakdown(active, s)
    return String.format(s.toolActiveFmt, tools)
}
