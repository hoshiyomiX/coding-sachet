package id.codingsachet.mobile.ui.components

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import id.codingsachet.mobile.Graph
import id.codingsachet.mobile.ui.LocalStrings

@Composable
fun Markdownish(text: String) {
    val blocks = remember(text) { parseMarkdown(text) }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        blocks.forEach { block ->
            when (block.kind) {
                "code" -> CodePanel(block.text, block.label.ifBlank { "code" })
                "rule" -> HorizontalDivider(Modifier.padding(vertical = 6.dp))
                "list" -> Row(
                    Modifier.padding(start = block.level.coerceAtMost(6).times(12).dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(if (block.label in listOf("-", "*", "+")) "•" else block.label,
                        color = MaterialTheme.colorScheme.primary)
                    RichText(block.text, Modifier.weight(1f))
                }
                "quote" -> Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text("▎", color = MaterialTheme.colorScheme.primary)
                    RichText(block.text, Modifier.weight(1f))
                }
                "heading" -> SelectionContainer {
                    Text(inlineMarkdown(block.text),
                        style = when (block.level) {
                            1 -> MaterialTheme.typography.titleLarge
                            2 -> MaterialTheme.typography.titleMedium
                            else -> MaterialTheme.typography.titleSmall
                        }, fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(top = 6.dp))
                }
                else -> RichText(block.text)
            }
        }
    }
}

@Composable
private fun RichText(text: String, modifier: Modifier = Modifier) {
    SelectionContainer(modifier) {
        Text(inlineMarkdown(text), style = MaterialTheme.typography.bodyMedium)
    }
}

/** Shared code/output surface; full contents remain selectable and copyable. */
@Composable
internal fun CodePanel(text: String, label: String, modifier: Modifier = Modifier) {
    val clipboard = LocalClipboardManager.current
    val s = LocalStrings.current
    var visibleCharacters by remember { mutableIntStateOf(12000) }
    Surface(modifier.fillMaxWidth(), shape = RoundedCornerShape(10.dp), color = MaterialTheme.colorScheme.surfaceVariant) {
        Column {
            Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp),
                verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                Text(label, style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f))
                TextButton(onClick = { clipboard.setText(AnnotatedString(text)) }) { Text(s.copyMessage) }
            }
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            SelectionContainer {
                Text(text.take(visibleCharacters).ifEmpty { if (Graph.prefs.lang == "en") "(empty)" else "(kosong)" },
                    fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.horizontalScroll(rememberScrollState()).padding(12.dp))
            }
            if (text.length > visibleCharacters) {
                TextButton(onClick = { visibleCharacters = (visibleCharacters + 12000).coerceAtMost(text.length) }) {
                    Text(if (Graph.prefs.lang == "en") "Show more · ${text.length - visibleCharacters} characters remaining"
                        else "Tampilkan lagi · ${text.length - visibleCharacters} karakter tersisa")
                }
            }
        }
    }
}

@Composable
private fun inlineMarkdown(text: String): AnnotatedString {
    val colors = MaterialTheme.colorScheme
    return buildAnnotatedString {
        fun render(value: String, depth: Int = 0) {
            if (depth > 8) { append(value); return }
            var i = 0
            while (i < value.length) {
                val marker = when {
                    value.startsWith("**", i) -> "**"
                    value.startsWith("__", i) -> "__"
                    value[i] == '`' -> "`"
                    value[i] == '*' -> "*"
                    else -> null
                }
                if (value[i] == '\\' && i + 1 < value.length && value[i + 1] in "\\`*_[]()") {
                    append(value[i + 1]); i += 2; continue
                }
                if (marker != null) {
                    val end = value.indexOf(marker, i + marker.length)
                    if (end > i + marker.length) {
                        val content = value.substring(i + marker.length, end)
                        withStyle(when (marker) {
                            "`" -> SpanStyle(fontFamily = FontFamily.Monospace, background = colors.surfaceVariant)
                            "*" -> SpanStyle(fontStyle = FontStyle.Italic)
                            else -> SpanStyle(fontWeight = FontWeight.Bold)
                        }) { if (marker == "`") append(content) else render(content, depth + 1) }
                        i = end + marker.length; continue
                    }
                }
                if (value[i] == '[') {
                    val labelEnd = value.indexOf("](", i + 1)
                    val urlEnd = if (labelEnd >= 0) value.indexOf(')', labelEnd + 2) else -1
                    if (urlEnd >= 0) {
                        val url = safeMarkdownUrl(value.substring(labelEnd + 2, urlEnd))
                        if (url != null) {
                            withLink(LinkAnnotation.Url(url, TextLinkStyles(SpanStyle(color = colors.primary, textDecoration = TextDecoration.Underline)))) {
                                render(value.substring(i + 1, labelEnd), depth + 1)
                            }
                            i = urlEnd + 1; continue
                        }
                    }
                }
                append(value[i++])
            }
        }
        render(text)
    }
}
