package id.codingsachet.mobile.api

import java.io.BufferedReader
import java.io.IOException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject

internal class SseProtocolException(message: String) : IOException(message)

/** SSE data fields belong to a frame, separated by an empty line. */
internal fun consumeSseEvents(
    reader: BufferedReader,
    isCancelled: () -> Boolean,
    onEvent: (JsonObject) -> Unit,
) {
    val data = StringBuilder()
    fun dispatch() {
        if (data.isEmpty() || isCancelled()) return
        val payload = data.toString().trimEnd('\n')
        data.setLength(0)
        if (payload.isBlank()) return
        val event = try {
            val parsed = Json.parseToJsonElement(if (payload == "[DONE]") "{\"type\":\"done\"}" else payload).jsonObject
            val type = parsed["type"] as? JsonPrimitive
            require(type?.isString == true && type.content.isNotBlank())
            parsed
        } catch (_: Exception) {
            // Do not expose stream contents in diagnostics.
            throw SseProtocolException("Invalid SSE event")
        }
        onEvent(event)
    }
    var first = true
    while (!isCancelled()) {
        val raw = reader.readLine() ?: break
        val line = if (first) raw.removePrefix("\uFEFF") else raw
        first = false
        if (line.isEmpty()) dispatch()
        else if (line.startsWith("data:")) {
            data.append(line.removePrefix("data:").removePrefix(" ")).append('\n')
            if (data.length > 8 * 1024 * 1024) throw SseProtocolException("SSE event too large")
        }
    }
    dispatch()
}
