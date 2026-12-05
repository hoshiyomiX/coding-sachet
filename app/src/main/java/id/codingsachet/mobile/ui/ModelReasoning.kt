package id.codingsachet.mobile.ui

import kotlinx.serialization.json.*

/** Explicit per-model gateway controls; absent metadata never implies support. */
data class ReasoningCapabilities(
    val effort: List<String> = emptyList(),
    val thinkingLevel: List<String> = emptyList(),
    val thinking: Boolean = false,
    val budgetMin: Long? = null,
    val budgetMax: Long? = null,
    val effortKnown: Boolean = effort.isNotEmpty(),
) {
    val available: Boolean get() = effort.isNotEmpty() || thinkingLevel.isNotEmpty() || thinking || budgetMin != null
}

object ModelReasoning {
    private val levelPattern = Regex("[a-z0-9_-]{1,32}")

    private fun level(value: JsonElement?): JsonPrimitive? = (value as? JsonPrimitive)?.takeIf {
        it.isString && it.content.matches(levelPattern)
    }

    private fun levels(value: JsonElement?): List<String> = (value as? JsonArray)?.mapNotNull {
        level(it)?.content?.takeIf { v -> v != "default" }
    }?.distinct().orEmpty()

    /** Same precedence as server/reasoning.js; shared fixtures cover both paths. */
    private fun effortCapabilities(model: JsonObject): Pair<List<String>, Boolean> {
        val parameter = (model["parameters"] as? JsonObject)?.get("reasoning_effort") as? JsonObject
        val capability = (model["capabilities"] as? JsonObject)?.get("reasoning") as? JsonObject
        val reasoning = model["reasoning"] as? JsonObject
        val declared = listOf(parameter?.get("enum"), capability?.get("effort"), reasoning?.get("effort"))
            .firstOrNull { it is JsonArray }
        if (declared != null) return levels(declared) to true

        val variants = when (val value = model["variants"]) {
            is JsonArray -> value.toList()
            is JsonObject -> value.values.toList()
            else -> emptyList()
        }
        val values = variants.mapNotNull { value ->
            val variant = value as? JsonObject ?: return@mapNotNull null
            if (variant["disabled"] == JsonPrimitive(true)) return@mapNotNull null
            val settings = variant["settings"] as? JsonObject
            val options = variant["options"] as? JsonObject
            val body = variant["body"] as? JsonObject
            listOf(settings?.get("reasoningEffort"), options?.get("reasoningEffort"),
                body?.get("reasoning_effort"), (body?.get("reasoning") as? JsonObject)?.get("effort"),
                variant["reasoningEffort"]).firstNotNullOfOrNull { level(it) }
        }
        return levels(JsonArray(values)) to values.isNotEmpty()
    }

    fun gatewayCapabilities(model: JsonObject): ReasoningCapabilities {
        val parameters = model["parameters"] as? JsonObject
        fun parameter(name: String) = parameters?.get(name) as? JsonObject
        val (effort, effortKnown) = effortCapabilities(model)
        val budget = parameter("thinking_budget")
        val min = (budget?.get("minimum") as? JsonPrimitive)?.longOrNull
        val max = (budget?.get("maximum") as? JsonPrimitive)?.longOrNull
        val validBudget = min != null && max != null && min >= 0 && max >= min && max <= 9007199254740991L
        return ReasoningCapabilities(effort,
            levels(parameter("thinking_level")?.get("enum")),
            (parameter("enable_thinking")?.get("type") as? JsonPrimitive)?.content == "boolean",
            min.takeIf { validBudget }, max.takeIf { validBudget }, effortKnown)
    }

    fun capabilities(value: JsonObject): ReasoningCapabilities {
        val effort = levels(value["effort"])
        val budget = value["budget"] as? JsonObject
        return ReasoningCapabilities(effort, levels(value["thinkingLevel"]),
            (value["thinking"] as? JsonPrimitive)?.booleanOrNull == true,
            (budget?.get("min") as? JsonPrimitive)?.longOrNull,
            (budget?.get("max") as? JsonPrimitive)?.longOrNull,
            (value["effortKnown"] as? JsonPrimitive)?.booleanOrNull ?: effort.isNotEmpty())
    }

    fun validate(options: JsonObject, caps: ReasoningCapabilities) {
        options.forEach { (key, value) ->
            val p = value as? JsonPrimitive ?: error("Invalid reasoning: $key")
            require(when (key) {
                "effort" -> p.isString && p.content in caps.effort
                "thinkingLevel" -> p.isString && p.content in caps.thinkingLevel
                "thinking" -> !p.isString && p.booleanOrNull != null && caps.thinking
                "thinkingBudget" -> !p.isString && p.longOrNull?.let {
                    caps.budgetMin != null && caps.budgetMax != null && it in caps.budgetMin..caps.budgetMax
                } == true
                else -> false
            }) { "Unsupported reasoning: $key. Select Default provider." }
        }
        require(options["thinking"] != JsonPrimitive(false) ||
            (options["thinkingBudget"] == null && options["thinkingLevel"] == null)) {
            "Thinking is disabled; reset its level/budget first."
        }
    }

    fun build(engine: String, selections: Map<String, JsonObject>): JsonObject = buildJsonObject {
        val chosen = selections.filterValues { it.isNotEmpty() }
        require(engine == "2.4.2" || chosen.isEmpty()) {
            "OpenCode $engine: reasoning overrides belum didukung; pilih Default provider"
        }
        if (chosen.isNotEmpty()) put("modelReasoning", buildJsonObject {
            chosen.forEach { (model, options) -> put(model, options) }
        })
    }
}
