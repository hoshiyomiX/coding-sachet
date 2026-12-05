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
fun EffortControls(model: String, enabled: Boolean = true, modifier: Modifier = Modifier, onChanged: () -> Unit = {}) {
    val prefs = Graph.prefs
    val provider = prefs.active
    key(model, provider.id, provider.baseUrl, prefs.engineVersion, prefs.apiKey) {
        EffortEditor(model, enabled, modifier, onChanged)
    }
}

@Composable
private fun EffortEditor(model: String, enabled: Boolean, modifier: Modifier, onChanged: () -> Unit) {
    val prefs = Graph.prefs
    val provider = prefs.active
    val apiKey = prefs.apiKey
    val english = prefs.lang == "en"
    val saved = prefs.reasoningFor(model)
    var open by remember { mutableStateOf(false) }
    var selected by remember(saved) { mutableStateOf(saved) }
    TextButton(modifier = modifier, enabled = enabled && model.isNotBlank(), onClick = { open = true }) {
        val effort = (selected["effort"] as? JsonPrimitive)?.contentOrNull
        Text("Effort · ${effort ?: if (english) "Default" else "Bawaan"}",
            maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
    if (open) {
        var caps by remember { mutableStateOf(ReasoningCapabilities()) }
        var loading by remember { mutableStateOf(true) }
        var error by remember { mutableStateOf<String?>(null) }
        var draft by remember { mutableStateOf(selected) }
        var budget by remember { mutableStateOf((draft["thinkingBudget"] as? JsonPrimitive)?.content.orEmpty()) }
        var showThinking by remember { mutableStateOf(selected.keys.any { it != "effort" }) }
        LaunchedEffect(model, provider, apiKey) {
            Graph.api.models(apiKey, provider).fold(
                { caps = Graph.api.reasoningCapabilities(apiKey, provider, model) },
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
            title = { Text("Effort · $model") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(if (english) "Saved for this provider, model and engine. Plan and Build share it when using the same model."
                        else "Disimpan untuk provider, model, dan engine ini. Plan dan Build berbagi pengaturan jika modelnya sama.")
                    if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                    error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                    if (legacy) Text(if (english) "Effort overrides are unavailable with this engine. Provider defaults apply."
                        else "Pengaturan effort belum tersedia pada engine ini. Menggunakan bawaan provider.")
                    else if (!loading && error == null && caps.effort.isEmpty()) {
                        Text(if (caps.effortKnown) {
                            if (english) "The gateway declares no selectable effort levels. Provider defaults apply."
                            else "Gateway tidak menyediakan level effort yang dapat dipilih. Menggunakan bawaan provider."
                        } else {
                            if (english) "Effort support is unknown: the model catalog does not list its levels. Provider defaults apply."
                            else "Dukungan effort belum diketahui: katalog model tidak mencantumkan levelnya. Menggunakan bawaan provider."
                        })
                    }
                    TextButton(onClick = { draft = buildJsonObject { }; budget = "" }) {
                        Text(if (english) "Default provider" else "Bawaan provider")
                    }
                    if (!legacy && !loading && error == null) {
                        ModelLevels("Effort", caps.effort, draft["effort"]) { update("effort", it) }
                        if (caps.thinking || caps.thinkingLevel.isNotEmpty() || caps.budgetMin != null || draft.keys.any { it != "effort" }) {
                            TextButton(onClick = { showThinking = !showThinking }) {
                                Text(if (english) "Thinking options" else "Opsi thinking")
                            }
                            if (showThinking) {
                                if (caps.thinking) ModelLevels("Thinking", listOf("true", "false"), draft["thinking"], boolean = true) { update("thinking", it) }
                                if (draft["thinking"] != JsonPrimitive(false)) {
                                    if (caps.thinkingLevel.isNotEmpty()) ModelLevels("Thinking level", caps.thinkingLevel, draft["thinkingLevel"]) { update("thinkingLevel", it) }
                                    if (caps.budgetMin != null) OutlinedTextField(
                                        value = budget,
                                        onValueChange = { budget = it; update("thinkingBudget", null) },
                                        label = { Text("Thinking budget (${caps.budgetMin}–${caps.budgetMax})") },
                                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                                        singleLine = true, modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                            }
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
private fun ModelLevels(label: String, levels: List<String>, selected: JsonElement?, boolean: Boolean = false, onSelect: (JsonElement?) -> Unit) {
    Text(label, style = MaterialTheme.typography.labelMedium)
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        FilterChip(selected = selected == null, onClick = { onSelect(null) }, label = { Text("Default") })
        levels.forEach { level ->
            val value = if (boolean) JsonPrimitive(level.toBoolean()) else JsonPrimitive(level)
            FilterChip(selected = selected == value, onClick = { onSelect(value) }, label = { Text(level) })
        }
    }
}
