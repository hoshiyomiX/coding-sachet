package id.codingsachet.mobile.ui.components

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import id.codingsachet.mobile.ui.LocalStrings
import id.codingsachet.mobile.ui.ToolCardUi
import id.codingsachet.mobile.ui.sachetSuccess
import id.codingsachet.mobile.Graph
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Monogram letter + theme color identifying a tool. */
@Composable
internal fun toolGlyph(name: String): Pair<String, Color> {
    val c = MaterialTheme.colorScheme
    return when (name) {
        "bash" -> "$" to c.primary
        "read_file", "read" -> "R" to c.secondary
        "write_file", "write" -> "W" to sachetSuccess()
        "edit" -> "E" to sachetSuccess()
        "list_dir" -> "L" to c.tertiary
        "todowrite" -> "C" to sachetSuccess()
        "grep" -> "G" to c.tertiary
        "glob" -> "*" to c.tertiary
        else -> "T" to c.secondary
    }
}

internal fun toolLabel(name: String, s: id.codingsachet.mobile.ui.SachetStrings): String = when (name) {
    "bash" -> s.toolBash
    "read_file", "read" -> s.toolRead
    "write_file", "write" -> s.toolWrite
    "edit" -> s.toolEdit
    "list_dir" -> s.toolList
    "todowrite" -> s.toolTodo
    "grep" -> s.toolGrep
    "glob" -> s.toolGlob
    "" -> s.toolUnknown
    else -> name
}

/** One line summary of the tool call shown when collapsed. */
internal fun summarize(card: ToolCardUi): String = when (card.name) {
    "bash" -> firstJsonField(card.args, "command") ?: card.args.lineSequence().firstOrNull() ?: ""
    "read_file", "read", "write_file", "write", "edit" ->
        firstJsonField(card.args, "filePath") ?: firstJsonField(card.args, "path") ?: firstJsonField(card.args, "file_path") ?: ""
    "glob" -> firstJsonField(card.args, "pattern") ?: firstJsonField(card.args, "path") ?: ""
    "grep" -> firstJsonField(card.args, "pattern") ?: firstJsonField(card.args, "query") ?: ""
    "list_dir" -> firstJsonField(card.args, "path") ?: ""
    "todowrite" -> firstJsonField(card.args, "todos")?.take(40) ?: ""
    else -> card.args.take(60)
}.take(72)

internal fun firstJsonField(json: String, field: String): String? = runCatching {
    val value = (Json.parseToJsonElement(json) as? JsonObject)?.get(field)
    if (value is JsonPrimitive) value.contentOrNull else value?.toString()
}.getOrNull()

/** Status color for one call (2-warna kebijakan + netral proses):
 *  running/interrupted = muted onSurfaceVariant (bukan aksen ketiga),
 *  done = success, failed = error. */
@Composable
private fun statusColor(ok: Boolean?): Color = when (ok) {
    null -> MaterialTheme.colorScheme.onSurfaceVariant
    true -> sachetSuccess()
    false -> MaterialTheme.colorScheme.error
}

@Composable
private fun statusText(card: ToolCardUi): String {
    val s = LocalStrings.current
    return when (card.ok) {
        null -> when {
            card.output != null -> if (Graph.prefs.lang == "en") "Result received" else "Hasil diterima"
            card.interrupted -> s.toolInterrupted
            else -> s.toolRunning
        }
        true -> s.toolDone
        false -> s.toolFailed
    }
}

/** One tool call as a single flat expandable line. */
@Composable
fun ToolCard(card: ToolCardUi) {
    val s = LocalStrings.current
    var open by remember(card.id) { mutableStateOf(false) }
    val (letter, glyphColor) = toolGlyph(card.name)

    Column(Modifier.fillMaxWidth().animateContentSize()) {
        Row(
            Modifier
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Button) { open = !open }
                .semantics {
                    stateDescription = if (Graph.prefs.lang == "en") {
                        if (open) "Expanded" else "Collapsed"
                    } else if (open) "Terbuka" else "Tertutup"
                }
                .heightIn(min = 48.dp)
                .padding(horizontal = 8.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                letter,
                color = glyphColor,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Bold,
                style = MaterialTheme.typography.labelMedium,
            )
            val summary = summarize(card)
            val line = if (summary.isBlank()) toolLabel(card.name, s)
            else "${toolLabel(card.name, s)} · $summary"
            Text(
                line,
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Text(statusText(card), style = MaterialTheme.typography.labelSmall,
                color = statusColor(card.ok), maxLines = 1)
            Icon(
                if (open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(16.dp),
            )
        }
        if (open) {
            if (card.args.isNotBlank()) {
                CodePanel(
                    if (card.name == "bash") firstJsonField(card.args, "command") ?: card.args else card.args.trim(),
                    if (card.name == "bash") "$ · shell" else if (Graph.prefs.lang == "en") "Arguments · JSON" else "Argumen · JSON",
                )
            }
            if (card.output != null) {
                CodePanel(
                    card.output,
                    if (Graph.prefs.lang == "en") "Output" else "Keluaran",
                    Modifier.padding(top = 6.dp, bottom = 8.dp),
                )
            }
        }
    }
}

/** Only the group header toggles the group, leaving child controls independent. */
@Composable
fun ToolCardGroup(cards: List<ToolCardUi>, title: String) {
    val s = LocalStrings.current
    var open by remember(cards.firstOrNull()?.id) { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(10.dp),
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.fillMaxWidth().animateContentSize(),
    ) {
        Column(Modifier.padding(horizontal = 6.dp, vertical = 4.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth().clickable(role = Role.Button) { open = !open }
                    .semantics {
                        stateDescription = if (Graph.prefs.lang == "en") {
                            if (open) "Expanded" else "Collapsed"
                        } else if (open) "Terbuka" else "Tertutup"
                    }.heightIn(min = 48.dp).padding(horizontal = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                // Rincian jenis tool, mis. "Terminal ×3 · Baca file ×2".
                val breakdown = cards.groupingBy { it.name }.eachCount()
                    .entries.sortedByDescending { it.value }
                    .joinToString(" · ") { (n, c) -> "${toolLabel(n, s)} ×$c" }
                Text(
                    if (breakdown.isBlank()) title else "$title · $breakdown",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                // Status ringkas grup: ada gagal → gagal; ada yang masih
                // berjalan → berjalan; ada terputus (run mati) → terputus.
                val running = cards.count { it.ok == null && it.output == null && !it.interrupted }
                val failed = cards.count { it.ok == false }
                val interrupted = cards.count { it.interrupted }
                val (status, color) = when {
                    failed > 0 -> s.toolFailed to MaterialTheme.colorScheme.error
                    running > 0 -> s.toolRunning to MaterialTheme.colorScheme.onSurfaceVariant
                    interrupted > 0 -> s.toolInterrupted to MaterialTheme.colorScheme.onSurfaceVariant
                    cards.any { it.ok == null } ->
                        (if (Graph.prefs.lang == "en") "Results" else "Hasil") to MaterialTheme.colorScheme.onSurfaceVariant
                    else -> s.toolDone to sachetSuccess()
                }
                Text(status, style = MaterialTheme.typography.labelSmall, color = color, maxLines = 1)
                Icon(
                    if (open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(16.dp),
                )
            }
            if (open) cards.forEach { ToolCard(it) }
        }
    }
}
