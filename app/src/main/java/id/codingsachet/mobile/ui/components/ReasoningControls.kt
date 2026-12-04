package id.codingsachet.mobile.ui.components

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import id.codingsachet.mobile.Graph
import id.codingsachet.mobile.ui.ModelReasoning
import id.codingsachet.mobile.ui.ReasoningCapabilities
import kotlinx.serialization.json.*

/** Shared editor used beside the selected model in Settings and chat. */
@Composable
fun ReasoningControls(model: String, enabled: Boolean = true, modifier: Modifier = Modifier, onChanged: () -> Unit = {}) {
    val prefs = Graph.prefs
    val provider = prefs.active
    val english = prefs.lang == "en"
    var open by remember(model, provider.baseUrl, prefs.engineVersion) { mutableStateOf(false) }
    var selected by remember(model, provider.baseUrl, prefs.engineVersion) { mutableStateOf(prefs.reasoningFor(model)) }
    TextButton(modifier = modifier, enabled = enabled && model.isNotBlank(), onClick = { open = true }) {
        val summary = selected.entries.joinToString(" · ") { it.value.jsonPrimitive.content }
        Text("Reasoning · ${summary.ifBlank { if (english) "Default provider" else "Bawaan provider" }}",
            maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
    if (open) {
        var caps by remember { mutableStateOf(ReasoningCapabilities()) }
        var loading by remember { mutableStateOf(true) }
        var error by remember { mutableStateOf<String?>(null) }
        var draft by remember { mutableStateOf(selected) }
        var budget by remember { mutableStateOf((draft["thinkingBudget"] as? JsonPrimitive)?.content.orEmpty()) }
        LaunchedEffect(model, provider.baseUrl) {
            Graph.api.models(prefs.apiKey, provider).fold(
                { caps = Graph.api.reasoningCapabilities(provider, model) },
                { error = it.message },
            )
            loading = false
        }
        fun update(key: String, value: JsonElement?) {
            draft = JsonObject(draft.toMutableMap().apply {
                if (value == null) remove(key) else put(key, value)
                if (key == "thinking" && value == JsonPrimitive(false)) {
                    remove("thinkingLevel"); remove("thinkingBudget"); budget = ""
                }
            })
        }
        val legacy = prefs.engineVersion != "2.4.2"
        val validation = runCatching {
            if (budget.isNotBlank()) {
                val number = budget.toLongOrNull() ?: kotlin.error("Invalid thinking budget")
                ModelReasoning.validate(JsonObject(draft + ("thinkingBudget" to JsonPrimitive(number))), caps)
            } else ModelReasoning.validate(draft, caps)
        }.exceptionOrNull()?.message
        AlertDialog(
            onDismissRequest = { open = false },
            title = { Text("Reasoning · $model") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(if (english) "Saved for this provider, model and engine. Plan and Build share it when using the same model."
                        else "Disimpan untuk provider, model, dan engine ini. Plan dan Build berbagi pengaturan jika modelnya sama.")
                    if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                    error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                    if (legacy) Text(if (english) "OpenCode 1.19.6: reasoning controls are not yet supported. Provider defaults apply."
                        else "OpenCode 1.19.6: kontrol reasoning belum didukung. Menggunakan bawaan provider.")
                    else if (!loading && !caps.available) Text(if (english) "The gateway does not declare reasoning controls for this model. Provider defaults apply."
                        else "Gateway belum menyatakan kontrol reasoning model ini. Menggunakan bawaan provider.")
                    TextButton(onClick = { draft = buildJsonObject { }; budget = "" }) {
                        Text(if (english) "Default provider" else "Bawaan provider")
                    }
                    if (!legacy && !loading && error == null) {
                        if (caps.effort.isNotEmpty()) ReasoningLevels("Reasoning effort", caps.effort, draft["effort"]) { update("effort", it) }
                        if (caps.thinking) ReasoningLevels("Thinking", listOf("true", "false"), draft["thinking"], boolean = true) { update("thinking", it) }
                        if (draft["thinking"] != JsonPrimitive(false)) {
                            if (caps.thinkingLevel.isNotEmpty()) ReasoningLevels("Thinking level", caps.thinkingLevel, draft["thinkingLevel"]) { update("thinkingLevel", it) }
                            if (caps.budgetMin != null) OutlinedTextField(
                                value = budget,
                                onValueChange = { budget = it; update("thinkingBudget", null) },
                                label = { Text("Thinking budget (${caps.budgetMin}–${caps.budgetMax})") },
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                                singleLine = true, modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                    if (!loading && validation != null && (draft.isNotEmpty() || budget.isNotBlank())) Text(validation, color = MaterialTheme.colorScheme.error)
                }
            },
            confirmButton = {
                TextButton(enabled = draft.isEmpty() && budget.isBlank() || (!legacy && !loading && error == null && validation == null), onClick = {
                    val options = JsonObject(draft.toMutableMap().apply {
                        budget.toLongOrNull()?.let { put("thinkingBudget", JsonPrimitive(it)) }
                    })
                    prefs.setReasoningFor(model, options)
                    selected = options
                    onChanged()
                    open = false
                }) { Text(if (english) "Save" else "Simpan") }
            },
            dismissButton = { TextButton(onClick = { open = false }) { Text(if (english) "Cancel" else "Batal") } },
        )
    }
}

@Composable
private fun ReasoningLevels(label: String, levels: List<String>, selected: JsonElement?, boolean: Boolean = false, onSelect: (JsonElement?) -> Unit) {
    Text(label, style = MaterialTheme.typography.labelMedium)
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        FilterChip(selected = selected == null, onClick = { onSelect(null) }, label = { Text("Default") })
        levels.forEach { level ->
            val value = if (boolean) JsonPrimitive(level.toBoolean()) else JsonPrimitive(level)
            FilterChip(selected = selected == value, onClick = { onSelect(value) }, label = { Text(level) })
        }
    }
}
