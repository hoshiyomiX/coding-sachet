package id.codingsachet.mobile.ui

import kotlinx.serialization.json.*

/** Explicit per-model gateway controls; absent metadata never implies support. */
data class ReasoningCapabilities(
    val effort: List<String> = emptyList(),
    val thinkingLevel: List<String> = emptyList(),
    val thinking: Boolean = false,
    val budgetMin: Long? = null,
    val budgetMax: Long? = null,
) {
    val available: Boolean get() = effort.isNotEmpty() || thinkingLevel.isNotEmpty() || thinking || budgetMin != null
}

object ModelReasoning {
    fun gatewayCapabilities(model: JsonObject): ReasoningCapabilities {
        val reasoning = ((model["capabilities"] as? JsonObject)?.get("reasoning") as? JsonObject)
            ?: model["reasoning"] as? JsonObject
        val parameters = model["parameters"] as? JsonObject
        fun parameter(name: String) = parameters?.get(name) as? JsonObject
        fun levels(value: JsonElement?) = (value as? JsonArray)?.mapNotNull {
            (it as? JsonPrimitive)?.takeIf { p -> p.isString && p.content.matches(Regex("[a-z0-9_-]{1,32}")) && p.content != "default" }?.content
        }?.distinct().orEmpty()
        val budget = parameter("thinking_budget")
        val min = (budget?.get("minimum") as? JsonPrimitive)?.longOrNull
        val max = (budget?.get("maximum") as? JsonPrimitive)?.longOrNull
        val validBudget = min != null && max != null && min >= 0 && max >= min && max <= 9007199254740991L
        return ReasoningCapabilities(levels(reasoning?.get("effort") ?: parameter("reasoning_effort")?.get("enum")),
            levels(parameter("thinking_level")?.get("enum")),
            (parameter("enable_thinking")?.get("type") as? JsonPrimitive)?.content == "boolean",
            min.takeIf { validBudget }, max.takeIf { validBudget })
    }

    fun capabilities(value: JsonObject): ReasoningCapabilities {
        fun levels(key: String) = (value[key] as? JsonArray)?.mapNotNull {
            (it as? JsonPrimitive)?.contentOrNull
        }.orEmpty()
        val budget = value["budget"] as? JsonObject
        return ReasoningCapabilities(levels("effort"), levels("thinkingLevel"),
            (value["thinking"] as? JsonPrimitive)?.booleanOrNull == true,
            (budget?.get("min") as? JsonPrimitive)?.longOrNull,
            (budget?.get("max") as? JsonPrimitive)?.longOrNull)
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
