package id.codingsachet.mobile.ui

import kotlinx.serialization.json.*

/** Shared contract for saved options, Settings preview and chat requests. */
object RequestOptions {
    val keys = setOf("temperature", "top_p", "max_tokens")
    private val json = Json

    fun parse(raw: String): JsonObject {
        if (raw.isBlank()) return buildJsonObject { }
        val value = json.parseToJsonElement(raw) as? JsonObject
            ?: error("Options must be a JSON object")
        validate(value)
        return value
    }

    fun validate(value: JsonObject) {
        value.forEach { (key, element) ->
            require(key in keys) { "Unsupported option: $key" }
            val p = element as? JsonPrimitive
            require(p != null && !p.isString && p != JsonNull) { "Invalid number: $key" }
            val n = p.doubleOrNull
            require(n != null && n.isFinite()) { "Invalid number: $key" }
            require(when (key) {
                "temperature" -> n in 0.0..2.0
                "top_p" -> n in 0.0..1.0
                else -> n >= 1 && n <= 9007199254740991.0 && n % 1.0 == 0.0
            }) { "Invalid range: $key" }
        }
    }

    fun build(raw: String, provider: String, modelProvider: String, plan: String, build: String,
        reasoning: JsonObject = buildJsonObject { }): JsonObject =
        buildJsonObject {
            parse(raw).forEach { (k, v) -> put(k, v) }
            OcOptions.build(provider, modelProvider, plan, build)?.forEach { (k, v) -> put(k, v) }
            reasoning.forEach { (k, v) -> put(k, v) }
        }

    fun matches(scheme: Scheme, raw: String, prompt: String): Boolean = runCatching {
        parse(raw) == parse(scheme.optionsJson) && prompt == Schemes.storedPrompt(scheme)
    }.getOrDefault(false)

    fun presetId(raw: String, prompt: String): String = Schemes.ALL.firstOrNull {
        matches(it, raw, prompt)
    }?.id ?: Schemes.CUSTOM_ID
}
