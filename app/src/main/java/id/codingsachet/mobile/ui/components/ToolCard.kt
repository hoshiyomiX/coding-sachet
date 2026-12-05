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
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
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
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/** Monogram letter + theme color identifying a tool. */
@Composable
internal fun toolGlyph(name: String): Pair<String, Color> {
    val c = MaterialTheme.colorScheme
    return when (toolKind(name)) {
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

/** Status color for one call (2-warna kebijakan + netral proses):
 *  running/interrupted = muted onSurfaceVariant (bukan aksen ketiga),
 *  done = success, failed = error. */
@Composable
private fun statusColor(ok: Boolean?): Color = when (ok) {
    null -> MaterialTheme.colorScheme.onSurfaceVariant
    true -> sachetSuccess()
    false -> MaterialTheme.colorScheme.error
}

/** The same threshold applies to persisted, inline and streaming calls. */
@Composable
fun ToolCards(cards: List<ToolCardUi>) {
    when (cards.size) {
        0 -> Unit
        1 -> ToolCard(cards.single())
        else -> ToolCardGroup(cards, String.format(LocalStrings.current.toolGroupFmt, cards.size))
    }
}

/** One tool call as a single flat expandable line. */
@Composable
fun ToolCard(card: ToolCardUi) {
    val s = LocalStrings.current
    var open by remember(card.id) { mutableStateOf(false) }
    var argumentsOpen by remember(card.id) { mutableStateOf(false) }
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
            Text(statusLabel(toolStatus(card), s), style = MaterialTheme.typography.labelSmall,
                color = statusColor(card.ok), maxLines = 1)
            Icon(
                if (open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(16.dp),
            )
        }
        if (open) {
            val english = Graph.prefs.lang == "en"
            val kind = toolKind(card.name)
            Text(card.name, style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(8.dp))
            if (kind == "bash") {
                CodePanel(
                    firstJsonField(card.args, "command") ?: card.args,
                    if (english) "Command · shell" else "Perintah · shell",
                )
                val cwd = firstJsonField(card.args, "workdir") ?: firstJsonField(card.args, "cwd")
                    ?: card.metadata?.get("cwd")?.let { (it as? JsonPrimitive)?.contentOrNull }
                cwd?.let { Text("cwd · $it", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall) }
            } else if (kind in listOf("read", "write", "edit", "grep", "glob", "list_dir")) {
                CodePanel(when (kind) {
                    "read", "write", "edit" -> fileSummary(card)
                    "grep", "glob" -> searchSummary(card)
                    else -> firstJsonField(card.args, "path").orEmpty()
                },
                    if (english) "Target" else "Sasaran")
            }
            if (card.args.isNotBlank()) {
                TextButton(onClick = { argumentsOpen = !argumentsOpen }) {
                    Text(if (english) "Arguments · JSON" else "Argumen · JSON")
                }
                if (argumentsOpen || kind !in listOf("bash", "read", "write", "edit", "grep", "glob", "list_dir")) {
                    CodePanel(card.args.trim(), if (english) "Arguments · JSON" else "Argumen · JSON")
                }
            }
            if (card.output != null) {
                val exit = (card.metadata?.get("exitCode") ?: card.metadata?.get("exit")) as? JsonPrimitive
                if (exit != null) Text("exit · ${exit.content}", style = MaterialTheme.typography.labelSmall)
                val truncated = (card.metadata?.get("truncated") as? JsonPrimitive)?.content == "true"
                if (truncated) Text(if (english) "Output is truncated; copying includes only the available content."
                    else "Keluaran dipotong; salinan hanya memuat isi yang tersedia.", color = MaterialTheme.colorScheme.onSurfaceVariant)
                CodePanel(
                    card.output,
                    when (kind) {
                        "read" -> if (english) "File contents" else "Isi file"
                        "grep", "glob", "list_dir" -> if (english) "Search results" else "Hasil pencarian"
                        else -> if (english) "Output" else "Keluaran"
                    },
                    Modifier.padding(top = 6.dp, bottom = 8.dp),
                )
                val diff = card.metadata?.get("diff") as? JsonPrimitive
                if (diff?.isString == true) CodePanel(diff.content, "Diff")
                if (argumentsOpen) {
                    card.data?.let { CodePanel(it.toString(), if (english) "Structured result · JSON" else "Hasil terstruktur · JSON") }
                    card.metadata?.takeIf { it.isNotEmpty() }?.let { CodePanel(it.toString(), "Metadata · JSON") }
                }
            }
        }
    }
}

/** Only the group header toggles the group, leaving child controls independent. */
@Composable
fun ToolCardGroup(cards: List<ToolCardUi>, title: String) {
    val s = LocalStrings.current
    var open by rememberSaveable(cards.firstOrNull()?.id) { mutableStateOf(false) }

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
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    val breakdown = toolGroupBreakdown(cards, s)
                    Text(
                        if (breakdown.isBlank()) title else "$title · $breakdown",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val color = when {
                        cards.any { toolStatus(it) == ToolStatus.Failed } -> MaterialTheme.colorScheme.error
                        cards.all { toolStatus(it) == ToolStatus.Done } -> sachetSuccess()
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    }
                    // Keep mixed states visible, including failures while another call runs.
                    Text(toolGroupStatusText(cards, s), style = MaterialTheme.typography.labelSmall, color = color)
                    toolGroupActiveText(cards, s)?.let { active ->
                        Text(active, style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
                Icon(
                    if (open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.size(16.dp),
                )
            }
            if (open) cards.forEach { card -> key(card.id) { ToolCard(card) } }
        }
    }
}
